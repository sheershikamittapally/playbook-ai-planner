from aws_cdk import (
    # Duration,
    Stack,
    CfnOutput,
    # aws_sqs as sqs,
    aws_dynamodb as dynamodb,
    RemovalPolicy,
    aws_lambda as _lambda,
    aws_ssm as ssm,
    Duration,
    aws_iam as iam,
    aws_stepfunctions as sfn,
    aws_stepfunctions_tasks as tasks,
    aws_scheduler as scheduler,
    aws_scheduler_targets as scheduler_targets,
    TimeZone,
    aws_sns as sns,
    aws_sns_subscriptions as subs,
    aws_cloudwatch as cloudwatch,
    aws_cloudwatch_actions as cw_actions,
    aws_logs as logs,
    aws_cognito as cognito,
    aws_secretsmanager as secretsmanager,
    aws_apigateway as apigw,
    aws_s3 as s3,
    aws_cloudfront as cloudfront,
    aws_cloudfront_origins as origins,
    aws_s3_deployment as s3deploy,
)
from constructs import Construct

class InfraStack(Stack):

    def __init__(self, scope: Construct, construct_id: str, **kwargs) -> None:
        super().__init__(scope, construct_id, **kwargs)
        user_profile_table=dynamodb.TableV2(
            self, "UserProfileTable",
            partition_key=dynamodb.Attribute(name="user_id", type=dynamodb.AttributeType.STRING),
            point_in_time_recovery_specification=dynamodb.PointInTimeRecoverySpecification(point_in_time_recovery_enabled=True),
            removal_policy=RemovalPolicy.RETAIN
        )
        tasks_table=dynamodb.TableV2(
                    self, "TasksTable",
                    partition_key=dynamodb.Attribute(name="user_id", type=dynamodb.AttributeType.STRING),
                    sort_key=dynamodb.Attribute(name="task_id", type=dynamodb.AttributeType.STRING),
                    point_in_time_recovery_specification=dynamodb.PointInTimeRecoverySpecification(point_in_time_recovery_enabled=True),
                    removal_policy=RemovalPolicy.RETAIN
                )
        plans_table=dynamodb.TableV2(
                    self, "PlansTable",
                    partition_key=dynamodb.Attribute(name="user_id", type=dynamodb.AttributeType.STRING),
                    sort_key=dynamodb.Attribute(name="plan_date", type=dynamodb.AttributeType.STRING),
                    time_to_live_attribute="expires_at",
                    removal_policy=RemovalPolicy.DESTROY
                )
        icalendar_layer = _lambda.LayerVersion(
            self, "IcalendarLayer",
            code=_lambda.Code.from_asset("layers/icalendar"),
            compatible_runtimes=[_lambda.Runtime.PYTHON_3_12]
        )

        student_user_id = self.node.try_get_context("student_user_id")

        sync_logs = logs.LogGroup(self, "SyncLogs", retention=logs.RetentionDays.ONE_MONTH, removal_policy=RemovalPolicy.DESTROY)
        planner_logs = logs.LogGroup(self, "PlannerLogs", retention=logs.RetentionDays.ONE_MONTH, removal_policy=RemovalPolicy.DESTROY)
        
        calendar_sync_fn = _lambda.Function(
            self, "CalendarSyncFunction",
            runtime=_lambda.Runtime.PYTHON_3_12,
            handler="sync.lambda_handler",
            code=_lambda.Code.from_asset("lambdas/calendar_sync"),
            layers=[icalendar_layer],
            timeout=Duration.seconds(60),
            environment={"TABLE_NAME": tasks_table.table_name, "USER_ID": student_user_id},
            log_group=sync_logs,
        )

        planner_fn = _lambda.Function(
            self, "PlannerFunction",
            runtime=_lambda.Runtime.PYTHON_3_12,
            handler="planner.lambda_handler",
            code=_lambda.Code.from_asset("lambdas/planner"),
            timeout=Duration.seconds(60),
            environment={"TABLE_NAME": tasks_table.table_name, "PLANS_TABLE": plans_table.table_name, "USER_ID": student_user_id},
            layers=[icalendar_layer],
            log_group=planner_logs,
        )

        tasks_table.grant_read_data(planner_fn)
        plans_table.grant_read_write_data(planner_fn)

        feed_url_param = ssm.StringParameter.from_secure_string_parameter_attributes(
            self, "FeedUrlParam",
            parameter_name="/playbook/schoology-feed-url"
        )

        tasks_table.grant_read_write_data(calendar_sync_fn)
        feed_url_param.grant_read(calendar_sync_fn)

        planner_fn.add_to_role_policy(iam.PolicyStatement(
            actions=["bedrock:InvokeModel"],
            resources=[
                f"arn:aws:bedrock:{self.region}:{self.account}:inference-profile/us.anthropic.claude-haiku-4-5-20251001-v1:0",
                "arn:aws:bedrock:*::foundation-model/anthropic.claude-haiku-4-5-20251001-v1:0",
                ],
        ))

        sync_step = tasks.LambdaInvoke(self, "SyncStep", lambda_function=calendar_sync_fn)
        planner_step = tasks.LambdaInvoke(self, "PlannerStep", lambda_function=planner_fn)

        sync_step.add_retry(
            errors=["States.ALL"],
            max_attempts=2,
            interval=Duration.seconds(30),
            backoff_rate=2
        )

        planner_step.add_retry(
                    errors=["States.ALL"],
                    max_attempts=2,
                    interval=Duration.seconds(30),
                    backoff_rate=2
                )

        sync_step.add_catch(planner_step, result_path="$.sync_error")

        definition = sync_step.next(planner_step)
        nightly_workflow = sfn.StateMachine(
            self, "NightlyWorkflow",
            definition_body=sfn.DefinitionBody.from_chainable(definition),
            timeout=Duration.minutes(10)
        )

        scheduler.Schedule(
            self, "NightlySchedule",
            schedule=scheduler.ScheduleExpression.cron(
                minute="0", hour="2", time_zone=TimeZone.AMERICA_NEW_YORK
            ),
            target=scheduler_targets.StepFunctionsStartExecution(nightly_workflow),
            description="Nightly calendar sync + plan at 2am Eastern",
        )

        alert_email = self.node.try_get_context("alert_email")
        alerts_topic = sns.Topic(self, "AlertsTopic")
        if alert_email:
            alerts_topic.add_subscription(subs.EmailSubscription(alert_email))

        workflow_alarm = cloudwatch.Alarm(
            self, "WorkflowFailedAlarm",
            metric=nightly_workflow.metric_failed(period=Duration.hours(1)),
            threshold=1,
            evaluation_periods=1,
            comparison_operator=cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
            treat_missing_data=cloudwatch.TreatMissingData.NOT_BREACHING,
        )
        workflow_alarm.add_alarm_action(cw_actions.SnsAction(alerts_topic))

        sync_alarm = cloudwatch.Alarm(
            self, "SyncErrorsAlarm",
            metric=calendar_sync_fn.metric_errors(period=Duration.hours(1)),
            threshold=1,
            evaluation_periods=1,
            comparison_operator=cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
            treat_missing_data=cloudwatch.TreatMissingData.NOT_BREACHING,
        )
        sync_alarm.add_alarm_action(cw_actions.SnsAction(alerts_topic))

        # Front-end hosting: private bucket, served only through CloudFront
        site_bucket = s3.Bucket(
            self, "SiteBucket",
            block_public_access=s3.BlockPublicAccess.BLOCK_ALL,
            encryption=s3.BucketEncryption.S3_MANAGED,
            enforce_ssl=True,
            removal_policy=RemovalPolicy.DESTROY,
            auto_delete_objects=True,
        )

        distribution = cloudfront.Distribution(
            self, "SiteDistribution",
            default_behavior=cloudfront.BehaviorOptions(
                origin=origins.S3BucketOrigin.with_origin_access_control(site_bucket),
                viewer_protocol_policy=cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
            ),
            default_root_object="index.html",
            price_class=cloudfront.PriceClass.PRICE_CLASS_100,
        )

        site_url = f"https://{distribution.distribution_domain_name}"

        s3deploy.BucketDeployment(
            self, "DeployFrontend",
            sources=[s3deploy.Source.asset("../frontend")],
            destination_bucket=site_bucket,
            distribution=distribution,
            distribution_paths=["/*"],
        )

        CfnOutput(self, "SiteUrl", value=site_url)

        user_pool = cognito.UserPool(
            self, "UserPool",
            self_sign_up_enabled=False,
            sign_in_aliases=cognito.SignInAliases(email=True),
            standard_attributes=cognito.StandardAttributes(email=cognito.StandardAttribute(required=True, mutable=True)),
            account_recovery=cognito.AccountRecovery.NONE,
            removal_policy=RemovalPolicy.RETAIN
        )

        user_pool.add_domain("UserPoolDomain", cognito_domain=cognito.CognitoDomainOptions(domain_prefix="playbook-planner-ssl281617"))

        google_secret = secretsmanager.Secret.from_secret_name_v2(
                    self, "google-oauth",
                    secret_name="playbook/google-oauth"
        )
        google_client_secret = google_secret.secret_value_from_json("client_secret")

        google_provider=cognito.UserPoolIdentityProviderGoogle(
            self, "GoogleProvider",
            user_pool=user_pool,
            client_id="53926670349-q5hbo6qkskv26urh068javtb5kqvkf6j.apps.googleusercontent.com",
            client_secret_value=google_client_secret,
            scopes=["openid", "email", "profile"],
            attribute_mapping=cognito.AttributeMapping(email=cognito.ProviderAttribute.GOOGLE_EMAIL)
        )

        web_client = user_pool.add_client(
            "WebClient",
            generate_secret=False,
            supported_identity_providers=[cognito.UserPoolClientIdentityProvider.GOOGLE],
            o_auth=cognito.OAuthSettings(
                flows=cognito.OAuthFlows(authorization_code_grant=True),
                scopes=[cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
                callback_urls=["http://localhost:3000/", f"{site_url}/"],
                logout_urls=["http://localhost:3000/", f"{site_url}/"],
            ),
        )
        web_client.node.add_dependency(google_provider)

        CfnOutput(
            self, "UserPoolId",
            value=user_pool.user_pool_id
        )

        CfnOutput(
            self, "WebClientId",
            value=web_client.user_pool_client_id
        )

        allowed_email=self.node.try_get_context("allowed_email")
        reminder_email=self.node.try_get_context("reminder_email")
        allowlist_logs = logs.LogGroup(self, "AllowlistLogs", retention=logs.RetentionDays.ONE_MONTH, removal_policy=RemovalPolicy.DESTROY)
        
        allowlist_fn = _lambda.Function(
                    self, "AllowlistFunction",
                    runtime=_lambda.Runtime.PYTHON_3_12,
                    handler="allowlist.lambda_handler",
                    code=_lambda.Code.from_asset("lambdas/allowlist"),
                    timeout=Duration.seconds(5),
                    environment={"ALLOWED_EMAIL": allowed_email},
                    log_group=allowlist_logs,
                )

        user_pool.add_trigger(cognito.UserPoolOperation.PRE_SIGN_UP, allowlist_fn)

        api_logs = logs.LogGroup(self, "ApiLogs", retention=logs.RetentionDays.ONE_MONTH, removal_policy=RemovalPolicy.DESTROY)
        
        api_fn = _lambda.Function(
                    self, "ApiFunction",
                    runtime=_lambda.Runtime.PYTHON_3_12,
                    handler="api.lambda_handler",
                    code=_lambda.Code.from_asset("lambdas/api"),
                    timeout=Duration.seconds(10),
                    log_group=api_logs,
                    environment={
                        "TASKS_TABLE": tasks_table.table_name,
                        "PLANS_TABLE": plans_table.table_name,
                        "PROFILE_TABLE": user_profile_table.table_name,
                        "FEED_PARAM_NAME": feed_url_param.parameter_name,
                        "ALLOWED_ORIGINS": f"http://localhost:3000,{site_url}",
                    }
                )

        tasks_table.grant(api_fn, "dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:BatchGetItem")
        plans_table.grant(api_fn, "dynamodb:GetItem", "dynamodb:Query")
        user_profile_table.grant(api_fn, "dynamodb:GetItem", "dynamodb:UpdateItem")
        feed_url_param.grant_write(api_fn)

        api = apigw.RestApi(
            self, "PlaybookApi",
            default_cors_preflight_options=apigw.CorsOptions(
                allow_origins=["http://localhost:3000", site_url],
                allow_headers=["Authorization", "Content-Type"],
                allow_methods=apigw.Cors.ALL_METHODS
            ),
            deploy_options=apigw.StageOptions(throttling_rate_limit=5, throttling_burst_limit=10)
        )

        api.add_gateway_response("Default4xx", type=apigw.ResponseType.DEFAULT_4_XX, response_headers={"Access-Control-Allow-Origin": f"'{site_url}'"})
        api.add_gateway_response("Default5xx", type=apigw.ResponseType.DEFAULT_5_XX, response_headers={"Access-Control-Allow-Origin": f"'{site_url}'"})

        authorizer = apigw.CognitoUserPoolsAuthorizer(
            self, "ApiAuthorizer",
            cognito_user_pools=[user_pool]
        )

        integration = apigw.LambdaIntegration(api_fn)
        auth = {"authorizer": authorizer, "authorization_type": apigw.AuthorizationType.COGNITO}

        me = api.root.add_resource("me")
        me.add_method("GET", integration, **auth)

        plan = api.root.add_resource("plan")
        plan.add_resource("today").add_method("GET", integration, **auth)
        plan.add_resource("week").add_method("GET", integration, **auth)

        tasks_resource = api.root.add_resource("tasks")
        tasks_resource.add_method("POST", integration, **auth)
        tasks_resource.add_resource("overdue").add_method("GET", integration, **auth)
        tasks_resource.add_resource("{task_id}").add_method("PATCH", integration, **auth)

        setup = api.root.add_resource("setup")
        setup.add_method("POST", integration, **auth)

        # ── Evening reminder Lambda ───────────────────────────────────────────
        reminder_logs = logs.LogGroup(
            self, "ReminderLogs",
            retention=logs.RetentionDays.ONE_MONTH,
            removal_policy=RemovalPolicy.DESTROY,
        )

        reminder_fn = _lambda.Function(
            self, "ReminderFunction",
            runtime=_lambda.Runtime.PYTHON_3_12,
            handler="reminder.lambda_handler",
            code=_lambda.Code.from_asset("lambdas/reminder"),
            timeout=Duration.seconds(10),
            log_group=reminder_logs,
            environment={
                "TASKS_TABLE": tasks_table.table_name,
                "USER_ID":     student_user_id,
                "SENDER_EMAIL": reminder_email,
                "TO_EMAIL":    allowed_email,
                "SITE_URL":    site_url,
            },
        )

        # DynamoDB: Query only (no read of other users' rows, no writes)
        tasks_table.grant(reminder_fn, "dynamodb:Query")

        # SES: SendEmail on the two verified identities only — no wildcard
        reminder_fn.add_to_role_policy(iam.PolicyStatement(
            actions=["ses:SendEmail"],
            resources=[
                f"arn:aws:ses:{self.region}:{self.account}:identity/{reminder_email}",
                f"arn:aws:ses:{self.region}:{self.account}:identity/{allowed_email}",
            ],
        ))

        # EventBridge Scheduler: 5:00 PM Eastern every day
        # LambdaInvoke creates and manages its own execution role automatically
        scheduler.Schedule(
            self, "EveningReminderSchedule",
            schedule=scheduler.ScheduleExpression.cron(
                minute="0", hour="17", time_zone=TimeZone.AMERICA_NEW_YORK,
            ),
            target=scheduler_targets.LambdaInvoke(reminder_fn),
            description="Evening reminder email at 5pm Eastern",
        )