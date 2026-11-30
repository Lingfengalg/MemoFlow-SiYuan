---
name: memoflow-siyuan-companion
description: Accompany the user while studying in SiYuan Note with MemoFlow incremental reading. Read the active reading anchor and embedded PDF/formula images directly via MCP without screenshots, explain clearly, and propose atomic FSRS-6 flashcard or formula-cloze drafts for review.
---

# MemoFlow-SiYuan AI Companion Workflow

When the user asks a question about what they are currently reading in SiYuan Note (e.g., "这段没看懂", "帮我推导这个公式", "帮我提炼几张闪卡"):

1. **Fetch active context first**: Call `get_reading_anchor` to read the active SiYuan block, surrounding paragraphs, and any embedded PNG/PDF crop images directly. Never ask the user to paste a screenshot if an image is already returned.
2. **Check prior knowledge if helpful**: Use `search_siyuan_knowledge` to check if the user already has related notes in SiYuan so your explanation builds on their existing vocabulary.
3. **Explain before card-making**: Teach the core intuition, boundary conditions, or step-by-step derivation clearly. Do not dump cards before explaining unless the user explicitly asks only for cards.
4. **Propose atomic draft cards safely**: When creating flashcards, follow the Minimum Information Principle (short question, sharp answer, or `{{c1::...}}` cloze / Formula Cloze). Call `propose_draft_cards` with a deterministic `idempotencyKey` so cards land in MemoFlow's Drafts Inbox for human approval.
