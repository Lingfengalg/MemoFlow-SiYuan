---
name: memoflow-siyuan-companion
description: Accompany the user while studying in SiYuan Note with MemoFlow incremental reading. Read the active reading anchor and embedded PDF/formula images directly via MCP without screenshots, explain clearly, and propose atomic FSRS-6 flashcard or formula-cloze drafts for review.
---

# MemoFlow-SiYuan AI Companion Workflow

When the user asks to explain the current page, PDF, formula, or a confusing part of a previous explanation in SiYuan Note (e.g., "详细精讲这一页", "这段没看懂", "帮我推导这个公式", "针对这段不懂的地方继续讲"):

1. **Fetch active context first**: Call `get_reading_anchor` to read the active SiYuan block, surrounding paragraphs, user follow-up question, and any embedded PNG / whole-page PDF images directly. Never ask the user to paste a screenshot if an image is already returned.
2. **Check prior knowledge if helpful**: Use `search_siyuan_knowledge` to check if the user already has related notes in SiYuan so your explanation builds on their existing vocabulary.
3. **Deliver & publish a deep, structured explanation back to SiYuan**:
   - Break down the page/concept thoroughly: **① 核心直觉与大局观 → ② 逐段/逐公式符号拆解 → ③ 关键推导步骤与几何/物理意义 → ④ 常见误区与典型例题**.
   - Call **`publish_ai_explanation`** to write the complete Markdown + LaTeX explanation directly back into the user's SiYuan document AND MemoFlow's interactive AI Explanation panel! That way, the user can immediately highlight ANY part of your explanation they still find tricky and turn it into an FSRS-6 flashcard, formula cloze, or follow-up question with 1 click.
4. **Propose atomic draft cards when asked**: When the user asks you to generate cards directly, follow the Minimum Information Principle (`{{c1::...}}` cloze or Formula Cloze) and call `propose_draft_cards` with a deterministic `idempotencyKey`.
