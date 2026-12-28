import json
import os
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from zoneinfo import ZoneInfo

import boto3
from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError

# ---------------------------------------------------------------------------
# Module-level setup – runs once per Lambda container, not per request
# ---------------------------------------------------------------------------

TASKS_TABLE     = os.environ["TASKS_TABLE"]
PLANS_TABLE     = os.environ["PLANS_TABLE"]
PROFILE_TABLE   = os.environ["PROFILE_TABLE"]
FEED_PARAM_NAME = os.environ["FEED_PARAM_NAME"]

EASTERN = ZoneInfo("America/New_York")

dynamodb = boto3.resource("dynamodb")
ssm      = boto3.client("ssm")

tasks_table   = dynamodb.Table(TASKS_TABLE)
plans_table   = dynamodb.Table(PLANS_TABLE)
profile_table = dynamodb.Table(PROFILE_TABLE)

VALID_CATEGORIES   = {"school", "extracurricular", "personal"}
VALID_LATE_REASONS = {
    "already done, forgot to check off",
    "overwhelmed",
    "had to prioritize something else",
    "didn't want to",
    "skipped it",
    "cancelled assignment",
    "already submitted",
    "rather not say",
}


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

# Convert Decimal values DynamoDB returns into plain ints or floats for JSON.
class _DecimalEncoder(json.JSONEncoder):
    def default(self, obj):
        if isinstance(obj, Decimal):
            return int(obj) if obj % 1 == 0 else float(obj)
        return super().default(obj)


# Single place that builds every API Gateway response.
def response(status, body):
    return {
        "statusCode": status,
        "headers": {"Access-Control-Allow-Origin": "http://localhost:3000"},
        "body": json.dumps(body, cls=_DecimalEncoder),
    }


# Return today's date as YYYY-MM-DD in America/New_York.
def today():
    return datetime.now(EASTERN).strftime("%Y-%m-%d")


# Return current UTC time as an ISO-8601 string.
def utc_now():
    return datetime.now(timezone.utc).isoformat()


# ---------------------------------------------------------------------------
# Route: GET /me
# ---------------------------------------------------------------------------

# Return the user's profile, defaulting gracefully when no item exists yet.
def get_me(user_id):
    result = profile_table.get_item(Key={"user_id": user_id})
    item   = result.get("Item", {})
    return response(200, {
        "privacy_accepted":    "privacy_accepted_at" in item,
        "schoology_connected": item.get("schoology_connected", False),
    })


# ---------------------------------------------------------------------------
# Shared plan helper
# ---------------------------------------------------------------------------

# Fetch each block's task and attach title, subject, category, due_date,
# due_time, and status to it. Blocks whose task can't be found are dropped.
def _join_blocks(user_id, blocks):
    if not blocks:
        return []

    # Deduplicate task IDs before hitting DynamoDB.
    task_ids = list({b["task_id"] for b in blocks})
    keys     = [{"user_id": user_id, "task_id": tid} for tid in task_ids]

    task_map = {}
    # batch_get_item accepts at most 100 keys; one student won't exceed that.
    result = dynamodb.batch_get_item(
        RequestItems={TASKS_TABLE: {"Keys": keys}}
    )
    for t in result.get("Responses", {}).get(TASKS_TABLE, []):
        task_map[t["task_id"]] = t

    joined = []
    for block in blocks:
        task = task_map.get(block["task_id"])
        if task is None:
            continue
        joined.append({
            **block,
            "title":    task.get("title"),
            "subject":  task.get("subject"),
            "category": task.get("category"),
            "due_date": task.get("due_date"),
            "due_time": task.get("due_time"),
            "status":   task.get("status"),
        })
    return joined


# ---------------------------------------------------------------------------
# Route: GET /plan/today
# ---------------------------------------------------------------------------

# Return today's plan blocks joined with task details, or an empty list.
def get_plan_today(user_id):
    td     = today()
    result = plans_table.get_item(Key={"user_id": user_id, "plan_date": td})
    item   = result.get("Item")
    if not item:
        return response(200, {"date": td, "blocks": []})

    blocks = _join_blocks(user_id, item.get("blocks", []))
    return response(200, {"date": td, "blocks": blocks})


# ---------------------------------------------------------------------------
# Route: GET /plan/week
# ---------------------------------------------------------------------------

# Return the next 7 days of plan blocks, each joined with task details.
def get_plan_week(user_id):
    td       = today()
    end_date = (datetime.strptime(td, "%Y-%m-%d") + timedelta(days=6)).strftime("%Y-%m-%d")

    result = plans_table.query(
        KeyConditionExpression=(
            Key("user_id").eq(user_id) &
            Key("plan_date").between(td, end_date)
        )
    )

    days = []
    for item in result.get("Items", []):
        # The Plans table has a "meta" item that must never appear in results.
        if item["plan_date"] == "meta":
            continue
        blocks = _join_blocks(user_id, item.get("blocks", []))
        days.append({"date": item["plan_date"], "blocks": blocks})

    return response(200, {"days": days})


# ---------------------------------------------------------------------------
# Route: POST /tasks
# ---------------------------------------------------------------------------

# Validate fields, check for time conflicts, and save a new manual task.
def post_tasks(user_id, body):
    # --- Validation ---
    title        = body.get("title", "").strip()
    due_date     = body.get("due_date", "")
    est_minutes  = body.get("est_minutes")
    category     = body.get("category", "")
    hard_deadline = body.get("hard_deadline")
    due_time     = body.get("due_time", "").strip() or None

    if not title:
        return response(400, {"message": "title is required"})
    if not due_date:
        return response(400, {"message": "due_date is required"})
    try:
        datetime.strptime(due_date, "%Y-%m-%d")
    except ValueError:
        return response(400, {"message": "due_date must be YYYY-MM-DD"})
    if not isinstance(est_minutes, int) or est_minutes <= 0:
        return response(400, {"message": "est_minutes must be a positive integer"})
    if category not in VALID_CATEGORIES:
        return response(400, {"message": f"category must be one of {sorted(VALID_CATEGORIES)}"})
    if not isinstance(hard_deadline, bool):
        return response(400, {"message": "hard_deadline must be a boolean"})
    if due_time:
        try:
            datetime.strptime(due_time, "%H:%M")
        except ValueError:
            return response(400, {"message": "due_time must be HH:MM"})

    # --- Conflict check ---
    warnings = []
    if due_time:
        new_start_mins = int(due_time[:2]) * 60 + int(due_time[3:])
        new_end_mins   = new_start_mins + est_minutes

        existing = tasks_table.query(
            KeyConditionExpression=Key("user_id").eq(user_id),
            FilterExpression=(
                "due_date = :d AND #st = :open AND attribute_exists(due_time)"
            ),
            ExpressionAttributeNames={"#st": "status"},
            ExpressionAttributeValues={":d": due_date, ":open": "open"},
        )
        for t in existing.get("Items", []):
            t_time = t.get("due_time", "")
            if not t_time:
                continue
            t_start = int(t_time[:2]) * 60 + int(t_time[3:])
            t_end   = t_start + int(t.get("est_minutes", 0))
            # Overlap: one interval starts before the other ends.
            if new_start_mins < t_end and t_start < new_end_mins:
                warnings.append(
                    f"Time window overlaps with '{t['title']}' ({t_time})"
                )

    # --- Save ---
    task_id = "man#" + str(uuid.uuid4())
    now     = utc_now()
    item    = {
        "user_id":      user_id,
        "task_id":      task_id,
        "title":        title,
        "due_date":     due_date,
        "est_minutes":  est_minutes,
        "category":     category,
        "hard_deadline": hard_deadline,
        "status":       "open",
        "minutes_done": 0,
        "source":       "manual",
        "created_at":   now,
        "updated_at":   now,
    }
    if due_time:
        item["due_time"] = due_time

    tasks_table.put_item(Item=item)
    return response(201, {"task_id": task_id, "warnings": warnings})


# ---------------------------------------------------------------------------
# Route: PATCH /tasks/{task_id}
# ---------------------------------------------------------------------------

# Apply progress or completion to a task; validate late reasons when needed.
def patch_task(user_id, task_id, body):
    minutes = body.get("minutes")
    done    = body.get("done")

    if not isinstance(minutes, int) or minutes < 0:
        return response(400, {"message": "minutes must be a non-negative integer"})
    if not isinstance(done, bool):
        return response(400, {"message": "done must be a boolean"})

    # Fetch the task first so we can read due_date before writing.
    result = tasks_table.get_item(Key={"user_id": user_id, "task_id": task_id})
    task   = result.get("Item")
    if not task:
        return response(404, {"message": "task not found"})

    due_date    = task.get("due_date", "")
    late_reason = body.get("late_reason", "").strip() or None
    submitted_at = body.get("submitted_at", "").strip() or None

    # Validate late-completion fields using the task's own due_date.
    if done:
        td = today()
        if due_date and due_date < td:
            if not late_reason:
                return response(400, {"message": "late_reason is required for overdue tasks"})
            if late_reason not in VALID_LATE_REASONS:
                return response(400, {"message": f"late_reason must be one of the allowed values"})
            if late_reason == "already submitted" and not submitted_at:
                return response(400, {"message": "submitted_at is required when late_reason is 'already submitted'"})

    # Build the update expression dynamically.
    now = utc_now()
    update_parts  = ["ADD minutes_done :mins SET updated_at = :now"]
    expr_names    = {}
    expr_values   = {":mins": minutes, ":now": now}

    if done:
        update_parts.append("#st = :done_status, completed_at = :now")
        expr_names["#st"] = "status"
        expr_values[":done_status"] = "done"
        if late_reason:
            update_parts.append("late_reason = :lr")
            expr_values[":lr"] = late_reason
        if submitted_at:
            update_parts.append("submitted_at = :sa")
            expr_values[":sa"] = submitted_at

    # Combine: "ADD ... SET ..." syntax requires careful assembly.
    # Split ADD and SET clauses so DynamoDB accepts the expression.
    add_clause = ""
    set_parts  = []
    for part in update_parts:
        if part.startswith("ADD "):
            add_clause = part
        else:
            set_parts.append(part)

    update_expr = add_clause
    if set_parts:
        update_expr += " SET " + ", ".join(set_parts)

    try:
        kwargs = {
            "Key": {"user_id": user_id, "task_id": task_id},
            "UpdateExpression": update_expr,
            "ConditionExpression": "attribute_exists(task_id)",
            "ExpressionAttributeValues": expr_values,
        }
        if expr_names:
            kwargs["ExpressionAttributeNames"] = expr_names
        tasks_table.update_item(**kwargs)

    except ClientError as e:
        if e.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return response(404, {"message": "task not found"})
        raise

    return response(200, {"ok": True})


# ---------------------------------------------------------------------------
# Route: GET /tasks/overdue
# ---------------------------------------------------------------------------

# Return open tasks whose due_date is more than 7 days before today.
def get_tasks_overdue(user_id):
    cutoff = (
        datetime.strptime(today(), "%Y-%m-%d") - timedelta(days=7)
    ).strftime("%Y-%m-%d")

    result = tasks_table.query(
        KeyConditionExpression=Key("user_id").eq(user_id),
        FilterExpression="#st = :open AND due_date < :cutoff",
        ExpressionAttributeNames={"#st": "status"},
        ExpressionAttributeValues={":open": "open", ":cutoff": cutoff},
    )

    tasks = sorted(result.get("Items", []), key=lambda t: t.get("due_date", ""))
    return response(200, {"tasks": tasks})


# ---------------------------------------------------------------------------
# Route: POST /setup
# ---------------------------------------------------------------------------

# Accept the privacy notice and Schoology link; save the link to SSM only.
def post_setup(user_id, claims, body):
    privacy_accepted = body.get("privacy_accepted")
    schoology_link   = body.get("schoology_link", "").strip()

    if privacy_accepted is not True:
        return response(400, {"message": "privacy_accepted must be true"})
    if not schoology_link.startswith("https://"):
        return response(400, {"message": "schoology_link must start with https://"})

    # Store the link encrypted in Parameter Store; never log or return it.
    ssm.put_parameter(
        Name=FEED_PARAM_NAME,
        Value=schoology_link,
        Type="SecureString",
        Overwrite=True,
    )

    now   = utc_now()
    email = claims.get("email", "")

    profile_table.update_item(
        Key={"user_id": user_id},
        UpdateExpression=(
            "SET privacy_accepted_at = :ts, "
            "schoology_connected = :t, "
            "email = :email, "
            "updated_at = :ts"
        ),
        ExpressionAttributeValues={
            ":ts":    now,
            ":t":     True,
            ":email": email,
        },
    )

    return response(200, {"ok": True})


# ---------------------------------------------------------------------------
# Handler
# ---------------------------------------------------------------------------

# Entry point: extract user_id, dispatch to the right route function.
def lambda_handler(event, context):
    claims  = event["requestContext"]["authorizer"]["claims"]
    user_id = claims["sub"]

    method   = event.get("httpMethod", "")
    resource = event.get("resource", "")

    raw_body = event.get("body") or "{}"
    try:
        body = json.loads(raw_body)
    except (json.JSONDecodeError, TypeError):
        return response(400, {"message": "invalid JSON body"})

    path_params = event.get("pathParameters") or {}

    if method == "GET"  and resource == "/me":
        return get_me(user_id)

    if method == "GET"  and resource == "/plan/today":
        return get_plan_today(user_id)

    if method == "GET"  and resource == "/plan/week":
        return get_plan_week(user_id)

    if method == "POST" and resource == "/tasks":
        return post_tasks(user_id, body)

    if method == "PATCH" and resource == "/tasks/{task_id}":
        task_id = path_params.get("task_id", "")
        if not task_id:
            return response(400, {"message": "task_id is required"})
        return patch_task(user_id, task_id, body)

    if method == "GET"  and resource == "/tasks/overdue":
        return get_tasks_overdue(user_id)

    if method == "POST" and resource == "/setup":
        return post_setup(user_id, claims, body)

    return response(404, {"message": "route not found"})
