"""Finto vLLM per i test: risponde in streaming ripetendo l'ultimo messaggio."""

import asyncio
import json
import sys

import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import StreamingResponse

app = FastAPI()


@app.get("/health")
async def health():
    return {}


@app.post("/v1/chat/completions")
async def completions(request: Request):
    body = await request.json()
    words = f"Eco: {body['messages'][-1]['content']}".split(" ")

    async def stream():
        for i, word in enumerate(words):
            delta = {"content": word if i == 0 else " " + word}
            yield f"data: {json.dumps({'choices': [{'delta': delta}]})}\n\n"
            await asyncio.sleep(0.02)
        usage = {"completion_tokens": len(words)}
        yield f"data: {json.dumps({'choices': [], 'usage': usage})}\n\n"
        yield "data: [DONE]\n\n"

    return StreamingResponse(stream(), media_type="text/event-stream")


@app.post("/pod-event")
async def pod_event(request: Request):
    # Finto bot: registra gli avvisi del pod ("ready" / "ended")
    body = await request.json()
    print(f"EVENT {body['event']} {body['pod']} {body['mac']} {body['detail']}", flush=True)
    return {}


@app.delete("/pods/{pod_id}")
async def delete_pod(pod_id: str, request: Request):
    # Finto RunPod: registra la richiesta di autodistruzione
    print(f"DELETE {pod_id} {request.headers.get('authorization')}", flush=True)
    return {}


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[1]), log_level="warning")
