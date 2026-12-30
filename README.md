# Playbook: an AI study planner

A serverless web app I'm building for my little brother. Every night it pulls his school assignments, uses Amazon Bedrock to plan his week around his schedule, and shows him a simple daily plan he signs into with Google.

**Status:** in testing, launching January 2027. Full write-up, screenshots, and architecture diagram coming soon.

## Built with
AWS CDK (Python) · Lambda · Step Functions · EventBridge · DynamoDB · Amazon Bedrock · Cognito · API Gateway · S3 · CloudFront

## How it works
1. A nightly workflow syncs his school calendar into DynamoDB
2. A planner Lambda asks Bedrock to build his day and week
3. A small API behind Cognito serves the plan to the front end on CloudFront

Security notes: least-privilege IAM, no secrets in code, and sign-in limited to one allowed account.
