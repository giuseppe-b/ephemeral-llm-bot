import os
import time

from dotenv import load_dotenv
from openai import OpenAI

# Legge il file .env e mette le variabili nell'ambiente
load_dotenv()

POD_URL = os.getenv("POD_URL")
API_KEY = os.getenv("VLLM_API_KEY")

# Client OpenAI che però parla con il tuo pod invece che con OpenAI
client = OpenAI(base_url=f"{POD_URL}/v1", api_key=API_KEY)

# Chiede al server quale modello è caricato e ne prende il nome
model = client.models.list().data[0].id
print(f"Connesso a: {model}\n(scrivi 'esci' per uscire)\n")

# Cronologia della conversazione: il modello non ricorda nulla da solo
history = [{"role": "system", "content": "Rispondi in italiano, in modo diretto."}]

while True:
    question = input("Tu: ")
    if question.strip().lower() == "esci":
        break

    history.append({"role": "user", "content": question})

    start = time.time()
    response = client.chat.completions.create(
        model=model,
        messages=history,
        max_tokens=1024,
        temperature=0.7,
    )
    elapsed = time.time() - start

    answer = response.choices[0].message.content
    history.append({"role": "assistant", "content": answer})

    tokens = response.usage.completion_tokens
    print(f"\nModello: {answer}")
    print(f"[{tokens} token in {elapsed:.1f} s = {tokens / elapsed:.0f} token/s]\n")