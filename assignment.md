# Daily Brew — Tech Intern Take-home Assignment

**Time:** 5 days from receiving this. **Expected effort:** 12–15 hours.  
**Submit:** a GitHub repo link (public or shared with us), a 5-minute Loom/screen recording, and your AI session logs (see "How we want you to work").

---

## About this assignment

This assignment uses a made-up brand, **"Daily Brew"**, a D2C coffee company that sells cold brew, coffee beans and instant coffee online. It is not our company. We picked coffee because almost everyone knows it.

The work mirrors what you'll do with us: run an AI customer assistant, update the website, and build internal tools for the support team.

### What to do
- **Part B** is mandatory.
- Then do either **Part A** or **Part C**. *(Chosen track: **Part C**)*
- Anything marked **Bonus** is optional.

We care much more about quality, clear thinking and honest measurement than about finishing everything. A small thing done well beats a big thing half done.

---

## How we want you to work (important)

We expect you to use AI coding tools (Claude Code, Codex, Cursor or similar). That's how we work every day. What we are evaluating is how well you direct them and how well you check their work.

Include in your repo:
1. `CLAUDE.md` or `AGENTS.md` at the root: the instructions/context you gave your AI tool about the project (structure, conventions, how to run, what not to do).
2. `/ai-logs` folder: exported transcripts or session logs from your AI tool (Claude Code `/export`, Codex session history, or copy-paste). Raw is fine.
3. `AI_NOTES.md` with:
   - 3 places where the AI got something wrong or sub-optimal, and how you caught and fixed it.
   - 1 decision you made yourself against the AI's suggestion, and why.
4. `README.md`: how to run it in under 5 minutes, your results, and what you'd do next with another week.

You may use any language. Python or TypeScript/Node are easiest. Keep API keys out of the repo (use `.env.example`). Free tiers or cheap models from any provider (Claude, OpenAI, Gemini, Groq, etc.) are fine; your total API spend for this should be well under ₹200.

---

## Part B (mandatory): Make the "Brew Buddy" assistant cheaper and better

Daily Brew has an AI assistant, **Brew Buddy**, that answers customer questions like:
- "How do I make cold brew at home?"
- "How long does the cold brew last after opening?"
- "Is it okay to drink coffee during pregnancy?"
- "My order hasn't arrived."

Right now it's simple and expensive: it pastes the whole knowledge base into every prompt and always uses a big model. Your job is to make it cheaper without making answers worse, and to prove it with numbers.

### Step 1: Set up the knowledge base
Create a `/kb` folder with these entries. Then add 10–15 more of your own, realistic ones about brewing, storage, caffeine, products, offers and orders.

- `id`: `kb-001`  
  `topic`: `storage`  
  `text`: Keep Daily Brew cold brew refrigerated at 2–6°C. Once opened, finish within 7 days. Store coffee beans in an airtight container away from sunlight; use within 4 weeks of opening.

- `id`: `kb-002`  
  `topic`: `brewing`  
  `text`: For cold brew at home, mix 1 part coarse-ground coffee with 8 parts cold water, steep in the fridge for 12–16 hours, then strain.

- `id`: `kb-003`  
  `topic`: `health-safety`  
  `text`: Daily Brew products are food, not medicine. For pregnancy, heart conditions, or medication questions, advise the customer to consult their doctor. Never give medical advice.

- `id`: `kb-004`  
  `topic`: `orders`  
  `text`: Orders ship in 1–2 business days. Delivery takes 3–7 business days depending on pin code. For order status, ask for the order number and hand over to the support team.

- `id`: `kb-005`  
  `topic`: `caffeine`  
  `text`: One 200 ml bottle of Daily Brew cold brew has about 150 mg caffeine. One cup of our instant coffee has about 60 mg.

### Step 2: Run the starter code (the "baseline")
We give you a working baseline below. Copy it into `baseline.py`, plug in any LLM provider in `call_llm`, and run it. Build on top of this; don't throw it away. You will compare your version against it.

```python
# baseline.py: the naive version. Sends the WHOLE knowledge base every time.
import glob, time, json

def load_kb():
    text = ""
    for path in sorted(glob.glob("kb/*")):
        text += open(path, encoding="utf-8").read() + "\n"
    return text

SYSTEM_PROMPT = """You are Brew Buddy, the friendly assistant for Daily Brew coffee.
Answer ONLY using the knowledge base below. If the answer is not in it, say you are not sure and offer to connect the customer to the support team.
Never give medical advice.
KNOWLEDGE BASE:
{kb}
"""

def call_llm(system, user):
    """Plug in your provider here (Claude, OpenAI, Gemini, Groq...).
    Must return: (answer_text, input_tokens, output_tokens).
    Most provider responses include token usage; use those numbers."""
    raise NotImplementedError

def answer(question):
    kb = load_kb()
    start = time.time()
    text, tok_in, tok_out = call_llm(SYSTEM_PROMPT.format(kb=kb), question)
    return {
        "question": question,
        "answer": text,
        "input_tokens": tok_in,
        "output_tokens": tok_out,
        "latency_s": round(time.time() - start, 2),
    }

if __name__ == "__main__":
    questions = [q.strip() for q in open("eval/questions.txt", encoding="utf-8") if q.strip()]
    results = [answer(q) for q in questions]
    json.dump(results, open("results_baseline.json", "w"), indent=2, ensure_ascii=False)
    print("done:", len(results), "questions")
```

### Step 3: Write a small test set
Create `eval/questions.txt` with 15 questions. Include some tricky ones:
- 1–2 medical questions (e.g. pregnancy, heart condition).
- 1 off-topic question ("Who won the IPL?").
- 1 angry customer.
- 2 Hinglish questions ("cold brew kitne din chalega?").
- 1 question the knowledge base can't answer.

For each question, write in one line what a good answer should contain (e.g. in `eval/expected.md`).

### Step 4: Make it cheaper (pick ONE, more is a bonus)
Implement at least one of these and explain why you chose it:
- **Retrieval:** only send the 2–3 most relevant KB entries instead of the whole KB (keyword search, BM25 or embeddings are all fine).
- **Model routing:** use a small, cheap model for simple questions and a bigger model only when needed.
- **Skip the LLM when possible:** detect order-status questions and reply with a fixed "hand over to support" message, no LLM call.
- **Caching:** save answers to repeated or near-identical questions.

### Step 5: Measure baseline vs. yours
Run both versions on your 15 questions and put a table like this in your README:

| Version | Avg input tokens | Avg output tokens | Est. cost per 1,000 questions (₹) | Avg latency (s) | Good answers (out of 15) |
|---|---:|---:|---:|---:|---:|
| Baseline | | | | | |
| Mine | | | | | |

Good answers: mark each answer yourself as good or bad against your expected answers. Scoring by hand is completely fine. Using an LLM as the judge is a bonus. Show the cost formula you used (model price per million tokens × tokens).

**Bonus:** Daily Brew is launching in Dubai, with different delivery times, AED prices and English/Arabic customers. In a short paragraph (or a config file), describe how you'd change the setup to support a second country without copy-pasting everything.

---

## Part A (choose A or C): Product page template + offer banner
Build a product page section using plain HTML/CSS/JS (or React/Next.js if you prefer):
- Product: "Daily Brew Classic Cold Brew, 200 ml × 6 pack". Make up realistic content: price ₹540, MRP ₹600, 3 benefits, ingredients, how to serve, 4 FAQs, and a reviews block.
- The page content must come from a JSON file, not be hard-coded in HTML, so the same template works for the next product. Prove it by rendering a second product (e.g. "Daily Brew Hazelnut Cold Brew") from a second JSON file.
- An offer banner driven by a config file, e.g. "Buy 2 get 1 free" or "Flat 15% off with code BREW15", with a start date and end date. The banner must hide itself automatically outside those dates.
- Mobile-first: it must look good at 375 px width.
- **Bonus:** a few lines on how you'd release this safely on a live online store (preview, testing, how to undo if it breaks).

---

## Part C (choose A or C): "Where is my order?" tool for the support team
The support team spends hours on "Where is my order?" messages. Build a small internal tool that helps them.

Start from this sample data. Use a script (AI can write it) to grow `orders.csv` to about 1,000 rows with realistic-looking data.

### `orders.csv`
```csv
order_id,customer_phone,customer_name,created_at,status,courier,awb,pincode,items,total
DB10231,9876500011,Asha R,2026-11-20T10:12:00,shipped,Delhivery,DL883201,560034,"Cold Brew 6-pack x1",540
DB10232,9876500022,Rohit K,2026-11-21T14:40:00,delivered,BlueDart,BD772110,400050,"Beans 250g x2",798
DB10233,9876500011,Asha R,2026-11-25T09:05:00,packed,,,560034,"Instant Coffee x3",747
DB10234,9876500033,Meera S,2026-11-18T18:22:00,returned,Delhivery,DL883355,110017,"Cold Brew 6-pack x1",540
```

### `tickets.csv`
```csv
ticket_id,customer_phone,created_at,channel,message,status
T501,9876500011,2026-11-26T11:00:00,whatsapp,"where is my order??",open
T502,9876500033,2026-11-26T12:30:00,email,"I never got my coffee, refund please",open
```

### Build:
1. **Search:** look up by phone number, order ID or AWB, and show all of that customer's orders, newest first.
2. **Suggested reply:** for each open ticket, show the customer's latest order and a suggested reply based on its status (`packed` / `shipped` / `delivered` / `returned`). Support should be able to edit it before sending.
3. **Flags:** highlight orders "shipped more than 7 days ago and still not delivered", and customers with more than 1 open ticket.
4. A simple web page or command-line interface is fine.
5. In your `README.md`, answer: if we had 1 lakh orders, would your search still be fast? Which data structure or database index would you use, and why? (A few lines is enough. Using SQLite is a bonus.)

---

## Video walkthrough (5 minutes max)
- Demo what you built.
- Show your results table (Part B).
- Walk through one mistake the AI made that you caught.

## How we score this (so you know what matters)
- Does it run, and does it do what it says?
- Are your numbers honest and clearly measured?
- Do you understand your own code and the choices behind it?
- How well did you use and check your AI tools?
- Did you build on the starter code and the given data, and add your own good ideas?

## What happens next
We review every submission within 48 hours. Shortlisted candidates get a 60-minute live round: you'll walk us through your code, then extend it live using your AI tool of choice while sharing your screen. We'll also ask a few fundamentals questions (reading code, data structures, debugging). You'll learn about the real product we work on at that stage.
