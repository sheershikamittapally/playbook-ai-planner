import boto3, os
from boto3.dynamodb.conditions import Key
from datetime import (
    datetime,
    date,
    timedelta
)
from zoneinfo import ZoneInfo
import json
import hashlib

tasks_table = boto3.resource("dynamodb", region_name="us-east-1").Table(os.environ["TABLE_NAME"])
plans_table = boto3.resource("dynamodb", region_name="us-east-1").Table(os.environ["PLANS_TABLE"])
bedrock = boto3.client("bedrock-runtime", region_name="us-east-1")
USER_ID = os.environ["USER_ID"]
MODEL_ID = "us.anthropic.claude-haiku-4-5-20251001-v1:0"

def build_schedule(open_tasks, judgements, today):
    work = []
    for t in open_tasks:
        j = judgements.get(t["task_id"], {})
        if t["remaining_minutes"] is not None:
            minutes = t["remaining_minutes"]
            estimated = False
        else:
            minutes = j.get("est_minutes")
            estimated = True
            if minutes is None:
                minutes = 30
                estimated = True
        target = date.fromisoformat(t["due_by"])
        if j.get("start_early") is True:
            target = target - timedelta(days=1)
        
        work.append({
            "task_id": t["task_id"],
            "minutes": int(minutes),
            "estimated": estimated,
            "target": target,
            "note": j.get("note", ""),
        })

    work.sort(key=lambda w: w["target"])

    days = []
    for i in range(7):
        d = today + timedelta(days=i)
        limit = 150 if d.weekday() < 5 else 180
        days.append({
            "date": d.isoformat(),
            "left": limit,
            "blocks": []
        })

    overflow = []
    for w in work:
        left = w["minutes"]
        last = (w["target"] - today).days
        if last < 0:
            last = 0
        if last > 6:
            last = 6
        placed = []
        for day in days[0 : last + 1]:
            if left == 0:
                break
            chunk = min(60, left, day["left"])
            if chunk > 0:
                block = {
                    "task_id": w["task_id"],
                    "minutes_today": chunk,
                    "estimated": w["estimated"],
                    "note": w["note"],
                }
                day["blocks"].append(block)
                placed.append(block)
                left -= chunk
                day["left"] -= chunk
    
        overflow.append((w, last, left, placed))
    
    for w, last, left, placed in overflow:
        if left > 0:
            if days[last]["left"] >= left:
                note = w["note"]
            else:
                note = "Over limit"
            block = {
                "task_id": w["task_id"],
                "minutes_today": left,
                "estimated": w["estimated"],
                "note": note,
            }
            days[last]["blocks"].append(block)
            placed.append(block)
            days[last]["left"] -= left
        if len(placed) > 1:
            for i, b in enumerate(placed, start=1):
                if b["note"] != "Over limit":
                    b["note"] = f"Part {i} of {len(placed)}"

    print(days)
    return days

def ask_ai(prompt, valid_ids):
    response = bedrock.converse(
            modelId=MODEL_ID,
            messages=[{"role": "user", "content": [{"text": prompt}]}],
            inferenceConfig={"temperature": 0, "maxTokens": 2000}
        )
    
    reply_text = response["output"]["message"]["content"][0]["text"]
        
    start = reply_text.find("[")
    end = reply_text.rfind("]") + 1
    clean = reply_text[start:end]
    
    try:
        parsed = json.loads(clean)
    except json.JSONDecodeError:
        print("invalid JSON:", reply_text)
        return None
    
    if not isinstance(parsed, list):
        print("expected a list, got:", type(parsed))
        return None
    
    judgements = {}
    for item in parsed:
            if item.get("task_id") not in valid_ids:
                continue
            if not isinstance(item.get("start_early"), bool):
                continue
            if "est_minutes" in item and not isinstance(item["est_minutes"], (int, float)):
                    continue
            judgements[item["task_id"]] = item
    
    return judgements


def lambda_handler(event, context):
    date_today = datetime.now(ZoneInfo("America/New_York")).date()
    overdue_cutoff = date_today - timedelta(days=7)
    items = tasks_table.query(KeyConditionExpression=Key("user_id").eq(USER_ID)).get("Items", [])

    open_tasks = []
    ai_tasks = []
    for x in items:
        if x.get("status") != "open":
            continue
        if date.fromisoformat(x["due_date"]) < overdue_cutoff:
            continue

        if x.get("est_minutes") is None:
            remaining_minutes = None
        else:
            remaining_minutes = int(x["est_minutes"]) - int(x.get("minutes_done", 0))

        open_tasks.append({
            "task_id": x["task_id"],
            "title": x["title"],
            "subject": x.get("subject", ""),
            "due_by": x["due_date"],
            "remaining_minutes": remaining_minutes
        })
        ai_tasks.append({
            "task_id": x["task_id"],
            "title": x["title"],
            "subject": x.get("subject", ""),
            "remaining_minutes": remaining_minutes
        })

    late_history = []
    for x in items:
        if not x.get("late_reason"):
            continue
        if not x.get("completed_at"):
            continue
        if date.fromisoformat(x["completed_at"][:10]) < date_today - timedelta(days=28):
            continue

        late_history.append({
            "subject": (x.get("subject", "")),
            "late_reason": (x.get("late_reason", ""))
        })
    print("late history:", late_history)

    tasks_json = json.dumps(ai_tasks)
    
    prompt_path = os.path.join(os.path.dirname(__file__), "prompt.txt")
    with open(prompt_path, "r") as f:
        template = f.read()
        
    prompt = (template
              .replace("{today}", date_today.isoformat())
              .replace("{tasks}", tasks_json)
              .replace("{late_history}", json.dumps(late_history)))

    text = json.dumps({"tasks": ai_tasks, "late_history": late_history}, sort_keys=True)
    input_hash = hashlib.sha256(text.encode()).hexdigest()
    meta = plans_table.get_item(Key={"user_id": USER_ID, "plan_date": "meta"}).get("Item")

    valid_ids = {t["task_id"] for t in open_tasks}

    if meta and meta.get("input_hash") == input_hash and "judgements" in meta:
        judgements = json.loads(meta["judgements"])
        print("inputs unchanged, reusing judgements (no Bedrock call)")
    else:
        judgements = None
        for attempt in range(2):
            judgements = ask_ai(prompt, valid_ids)
            if judgements is not None:
                break
            print("attempt", attempt + 1, "failed")

        if judgements is None:
            print("AI failed twice, keeping previous plan")
            raise RuntimeError("AI failed twice; previous plan kept")
        plans_table.put_item(Item={
            "user_id": USER_ID,
            "plan_date": "meta",
            "input_hash": input_hash,
            "judgements": json.dumps(judgements),
        })
    
    print(len(judgements), "of", len(open_tasks), "tasks passed validation")

    days = build_schedule(open_tasks, judgements, date_today)
    now = datetime.now(ZoneInfo("UTC"))
    generated_at = now.isoformat()
    expires_at = int((now + timedelta(days=30)).timestamp())

    with plans_table.batch_writer() as batch:
        for day in days:
            batch.put_item(Item={
                "user_id": USER_ID,
                "plan_date": day["date"],
                "blocks": day["blocks"],
                "generated_at": generated_at,
                "model_id": MODEL_ID,
                "expires_at": expires_at
            })
    print("wrote", len(days), "days")
    return days

if __name__ == "__main__":
    lambda_handler({}, None)