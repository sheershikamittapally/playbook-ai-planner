import os

allowed_email = os.environ["ALLOWED_EMAIL"].strip().lower()

def lambda_handler(event, context):
    signup_email=event["request"]["userAttributes"]["email"].strip().lower()

    if signup_email == allowed_email:
        print("allowed")
        return event
    else:
        print("rejected")
        raise Exception("Sign-up not allowed")