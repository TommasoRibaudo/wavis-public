"""Wake link for the Wavis single box.

GET <function-url>/?t=<token> starts the box if it is stopped. Anything without
the right token gets a bare 404, so the URL reveals nothing on its own.
The box stops itself again when idle (deploy/single-box-idle-stop.sh).
"""

import hashlib
import hmac
import os

import boto3

INSTANCE_ID = os.environ["INSTANCE_ID"]
TOKEN_SHA256 = os.environ["TOKEN_SHA256"]
ec2 = boto3.client("ec2")


def page(status, text):
    return {
        "statusCode": status,
        "headers": {"Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store"},
        "body": text + "\n",
    }


def handler(event, _context):
    token = (event.get("queryStringParameters") or {}).get("t", "")
    digest = hashlib.sha256(token.encode()).hexdigest()
    if not hmac.compare_digest(digest, TOKEN_SHA256):
        return page(404, "Not found")

    state = ec2.describe_instances(InstanceIds=[INSTANCE_ID])["Reservations"][0]["Instances"][0]["State"]["Name"]
    if state == "running":
        return page(200, "Wavis is already running.")
    if state == "stopped":
        try:
            ec2.start_instances(InstanceIds=[INSTANCE_ID])
        except ec2.exceptions.ClientError as error:
            # A Spot box stopped by an AWS interruption is restarted by AWS
            # itself once capacity returns and refuses a manual start.
            return page(503, f"AWS can't start Wavis right now ({error.response['Error']['Code']}). Try again later.")
        return page(202, "Starting Wavis. It will be ready in about 2 minutes.")
    return page(202, f"Wavis is {state}. Try again in a minute.")
