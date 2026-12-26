import json

def lambda_handler(event, context):
    user_id = event["requestContext"]["authorizer"]["claims"]["sub"]

    return {
        "statusCode": 200,
        "headers": {"Access-Control-Allow-Origin": "http://localhost:3000"},
        "body": json.dumps({"user_id": user_id})
    }