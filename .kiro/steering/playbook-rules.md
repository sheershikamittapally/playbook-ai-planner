# Playbook project rules

## What this is
A serverless study planner for one student. Design lives in docs/design.md.
AWS CDK (Python) in infra/infra/infra_stack.py. Lambdas in infra/lambdas/<name>/.

## Stack
- Python 3.12 Lambdas, AWS CDK in Python, us-east-1
- DynamoDB tables: User Profile, Tasks, Plans
- Cognito user pool with Google sign-in; API Gateway REST API with a Cognito authorizer

## Rules
- user_id always comes from the verified Cognito token claims ("sub"), never from the request body
- User input writes only to the Tasks or User Profile tables. Only the nightly Planner writes Plans.
- Use update_item, not put_item, when changing existing tasks
- Least privilege: grant each Lambda only the table actions it needs
- Never log emails, tokens, or the Schoology link
- The Schoology link lives in Parameter Store and is write-only from the API
- Never put secrets, emails, or real student data in code or the repo
- Never run cdk deploy or any AWS command that changes resources. Suggest the command and let me run it.
- I'm learning: explain each change in plain words before making it, and keep code simple and readable