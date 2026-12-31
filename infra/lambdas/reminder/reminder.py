import boto3
import os
from boto3.dynamodb.conditions import Key
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

tasks_table = boto3.resource("dynamodb", region_name="us-east-1").Table(os.environ["TASKS_TABLE"])
ses = boto3.client("sesv2", region_name="us-east-1")

USER_ID      = os.environ["USER_ID"]
SENDER_EMAIL = os.environ["SENDER_EMAIL"]
TO_EMAIL     = os.environ["TO_EMAIL"]
SITE_URL     = os.environ["SITE_URL"]


def query_all_tasks():
    # Get every task for this user, page by page.
    items = []
    kwargs = {"KeyConditionExpression": Key("user_id").eq(USER_ID)}
    while True:
        resp = tasks_table.query(**kwargs)
        items.extend(resp.get("Items", []))
        last = resp.get("LastEvaluatedKey")
        if not last:
            break
        kwargs["ExclusiveStartKey"] = last
    return items


def lambda_handler(event, context):
    tomorrow = (datetime.now(ZoneInfo("America/New_York")) + timedelta(days=1)).date()
    tomorrow_str = tomorrow.isoformat()

    all_tasks = query_all_tasks()

    # Keep school tasks that are not done and due exactly tomorrow.
    due_tomorrow = [
        t for t in all_tasks
        if t.get("category") == "school"
        and t.get("status") == "open"
        and str(t.get("due_date", ""))[:10] == tomorrow_str
    ]

    count = len(due_tomorrow)

    if count == 0:
        subject = "Playbook: nothing due tomorrow"
        body = (
            "Hey, it's Coach Moss.\n\n"
            "You're all clear for tomorrow. No school assignments due.\n"
            "Enjoy your night and get some rest.\n\n"
            f"See you at {SITE_URL}"
        )
    else:
        thing = "1 thing" if count == 1 else f"{count} things"
        subject = f"Playbook: {thing} due tomorrow"

        bullet_lines = "\n".join(f"  • {t.get('title', 'Untitled Task')}" for t in due_tomorrow)
        body = (
            "Hey, it's Coach Moss.\n\n"
            f"You've got {thing} due tomorrow. Get them done tonight or first thing in the morning:\n\n"
            f"{bullet_lines}\n\n"
            f"Open your lineup at {SITE_URL}"
        )

    ses.send_email(
        FromEmailAddress=SENDER_EMAIL,
        Destination={
            "ToAddresses": [TO_EMAIL],
            "CcAddresses": [SENDER_EMAIL],
        },
        Content={
            "Simple": {
                "Subject": {"Data": subject, "Charset": "UTF-8"},
                "Body": {"Text": {"Data": body, "Charset": "UTF-8"}},
            }
        },
    )

    # Log counts only, never addresses or body content.
    if count == 0:
        print("0 school tasks due tomorrow, all-clear email sent")
    else:
        print(f"{count} school task(s) due tomorrow, reminder email sent")
