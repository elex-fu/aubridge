#!/usr/bin/python3
"""Deterministic offline CLI for tests. Uses no network, real account or credentials."""
import json
import os
from pathlib import Path
import sys
import time
if "status" in sys.argv and "auth" in sys.argv:
    account="synthetic-other-account" if (Path.home()/"test-other-account").exists() else "synthetic-budget-test"
    print(json.dumps(dict(loggedIn=True,authMethod="claude.ai",apiProvider="firstParty",accountId=account)))
    sys.exit()
sys.stdin.readline()
root=Path(os.environ["AUBRIDGE_TEST_COUNTER_DIR"]) if "AUBRIDGE_TEST_COUNTER_DIR" in os.environ else Path.home()
# Mark when a request has really reached the upstream, then hold for the concurrent test.
with (root/"test-dispatches").open("a") as log: log.write("start\n")
if (root/"test-failure").exists(): sys.exit(1)
for _ in range(100):
    if not (root/"test-hold").exists(): break
    time.sleep(.05)
partial=(root/"test-no-usage").exists()
zero_usage=(root/"test-zero-usage").exists()
def event(t,**v): print(json.dumps(dict(type="stream_event",event=dict(type=t,**v))),flush=True)
msg=dict(id="msg_offline",model="sonnet",role="assistant",type="message",content=[])
if (root/"test-no-model").exists(): msg.pop("model")
if (root/"test-snapshot").exists(): msg["model"]="sonnet-20250929"
if not partial: msg["usage"]=dict(input_tokens=0 if zero_usage else 11,cache_read_input_tokens=0 if zero_usage else 2,output_tokens=0)
event("message_start",message=msg)
if (root/"test-tool").exists():
    event("content_block_start",index=0,content_block=dict(type="tool_use",id="test_call",name="mcp__aubridge__tool_0",input={}))
    event("content_block_delta",index=0,delta=dict(type="input_json_delta",partial_json='{"code":"OK"}'))
    event("content_block_stop",index=0)
    event("message_delta",delta=dict(stop_reason="tool_use"),usage=dict(output_tokens=7))
    event("message_stop")
    # The verifier should end this run rather than wait for a tool result.
    time.sleep(30)
    sys.exit()
event("content_block_start",index=0,content_block=dict(type="text",text=""))
text="HELLO"
if (root/"test-structured").exists():
    text=json.dumps(dict(even=[2,8],sum=10 if (root/"test-wrong").exists() else 15))
event("content_block_delta",index=0,delta=dict(type="text_delta",text=text))
event("content_block_stop",index=0)
event("message_delta",delta=dict(stop_reason="end_turn"),**({} if partial else {"usage":{"output_tokens":0 if zero_usage else 3}}))
event("message_stop")
print(json.dumps(dict(type="result",is_error=False)),flush=True)
