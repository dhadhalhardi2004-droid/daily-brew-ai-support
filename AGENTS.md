# AGENTS.md — AI Coding Instructions for Daily Brew Assignment

## Project Overview
This repository implements the Daily Brew take-home assignment in **JavaScript (ES6+ ES Modules)** on **Node.js 20+**:
- **Part B (`part-b/`, `kb/`, `eval/`)**: Brew Buddy AI assistant optimization (baseline vs. retrieval + order-status bypass) and evaluation.
- **Part C (`part-c/`)**: Internal customer support and intelligence workspace using Express, SQLite (`better-sqlite3`), and vanilla HTML/CSS/JS.

## Stack & Conventions
- **Language**: JavaScript only (ES Modules `"type": "module"`). Do **not** add Python or TypeScript files.
- **Database**: `better-sqlite3` with parameterized SQL queries (`?` placeholders) — never string-interpolate user input into SQL.
- **LLM SDK**: `@google/genai` reading `GEMINI_API_KEY` from environment variables via `dotenv`.
- **Tests**: Node.js built-in test runner (`node --test`).
- **Frontend**: Plain HTML, CSS, and vanilla JavaScript (no React/Tailwind build steps).

## Clean Separation Rules
- Keep **Part B** and **Part C** decoupled: no cross-imports between `part-b/` and `part-c/`.
- Keep `/kb` and `/eval` at the repository root as specified in `assignment.md`.
- Keep Part B and Part C source trees independent. Connect the separately launched services over HTTP; do not import one source tree from the other.

## Guardrails (What NOT to Do)
- **Never commit secrets or `.env`** — use `.env.example` only.
- **Never give medical advice** in Brew Buddy (must advise consulting a doctor for pregnancy, heart conditions, or medication questions).
- **Never fabricate** benchmark results, token counts, test outputs, or AI logs.
- **Never make unsupported promises** in Part C suggested replies (do not promise specific refund timelines, free replacements, or guaranteed delivery dates not backed by order data).
- **Preserve seed data**: keep `kb-001`..`kb-005`, the 4 sample orders (`DB10231`–`DB10234`), and the 2 sample tickets (`T501`, `T502`) intact.

## How to Run & Verify
- Install dependencies: `npm install`
- Run tests: `npm test`
- Seed Part C database: `npm run seed` (or `npm run setup:part-c` to regenerate CSVs + seed)
- Start both local app services: `npm start` (Part C UI/API on port 3000; Part B AI API on loopback port 3101)
- Start a service alone for development: `npm run start:part-c` or `npm run start:brew-buddy`
- Run Part B evaluation (requires `GEMINI_API_KEY` in `.env`): `npm run eval`
