const STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'am', 'be', 'been', 'being',
  'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from', 'as', 'into',
  'like', 'about', 'can', 'could', 'would', 'should', 'will', 'do', 'does',
  'did', 'have', 'has', 'had', 'what', 'which', 'who', 'whom', 'whose',
  'when', 'where', 'why', 'how', 'give', 'me', 'tell', 'explain', 'show',
  'find', 'please', 'need', 'want', 'i', 'we', 'you', 'my', 'your', 'our',
  'project', 'projects', 'code', 'example', 'best', 'good', 'some', 'any',
]);

export const extractQueryKeywords = (text = '') =>
  String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9+#._/\s-]/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w));

export const scoreCatalogProducts = (products = [], prompt = '', options = {}) => {
  const { budget, techStack = [], projectType } = options;
  const cleanPrompt = String(prompt || '').toLowerCase();
  const keywords = extractQueryKeywords(cleanPrompt);
  const asksFree = /\bfree\b|\bno\s+cost\b|\bzero\s+cost\b/i.test(cleanPrompt);
  const asksPaid = /\bpaid\b|\bpremium\b|\bbuy\b|\bpurchase\b/i.test(cleanPrompt);

  const scored = products.map((p) => {
    const titleLower = (p.title || '').toLowerCase();
    const shortLower = (p.shortDescription || '').toLowerCase();
    const fullLower = (p.fullDescription || '').toLowerCase();
    const catLower = p.category?.name ? p.category.name.toLowerCase() : '';
    const techNames = (p.technologies || []).map((t) =>
      (t.technology?.name || t.name || '').toLowerCase()
    );

    let relevance = 0;
    const matchedTerms = [];

    for (const kw of keywords) {
      let hit = false;
      if (titleLower.includes(kw)) {
        relevance += 22;
        hit = true;
      }
      if (techNames.some((t) => t.includes(kw))) {
        relevance += 20;
        hit = true;
      }
      if (catLower.includes(kw)) {
        relevance += 16;
        hit = true;
      }
      if (shortLower.includes(kw)) {
        relevance += 10;
        hit = true;
      } else if (fullLower.includes(kw)) {
        relevance += 6;
        hit = true;
      }
      if (hit) matchedTerms.push(kw);
    }

    if (projectType && p.productType === projectType) relevance += 10;
    if (Array.isArray(techStack) && techStack.length > 0) {
      for (const pref of techStack) {
        if (techNames.includes(pref.toLowerCase())) relevance += 14;
      }
    }
    if ((budget === 'free' || asksFree) && p.isFree) relevance += 18;
    if ((budget === 'paid' || asksPaid) && !p.isFree) relevance += 12;

    return {
      ...p,
      price: Number(p.price || 0),
      technologies: (p.technologies || []).map((t) => t.technology || t),
      rawRelevance: relevance,
      matchedTerms: [...new Set(matchedTerms)],
      aiMatchScore: relevance > 0 ? Math.min(99, Math.max(58, 52 + relevance)) : 0,
    };
  });

  scored.sort((a, b) => b.rawRelevance - a.rawRelevance);
  return scored;
};

const safeEvaluateMath = (prompt = '') => {
  const cleaned = prompt
    .replace(/^(what\s+is|calculate|compute|solve|eval|=)\s+/i, '')
    .replace(/\?+$/, '')
    .trim();
  if (!cleaned || !/^[0-9+\-*/().%\s^]+$/.test(cleaned) || !/[0-9]/.test(cleaned) || !/[+\-*/%^]/.test(cleaned)) {
    return null;
  }
  try {
    const jsExpr = cleaned.replace(/\^/g, '**');
    const result = Function(`"use strict"; return (${jsExpr});`)();
    if (typeof result === 'number' && Number.isFinite(result)) {
      return `${cleaned} = **${result}**`;
    }
  } catch {
    return null;
  }
  return null;
};

const callLlmProvider = async ({ prompt, history = [], catalogContext }) => {
  const systemPrompt = [
    'You are Harbor AI Copilot, an accurate, helpful engineering assistant for CoderHarbor.',
    'Rules:',
    '1. Answer the user\'s EXACT question directly, accurately, and concisely. Never give generic boilerplate.',
    '2. If they ask about CoderHarbor marketplace projects, pricing, free kits, live previews, or available stacks, answer strictly from the Live Catalog below (never invent non-existent products).',
    '3. If they ask a programming, SQL, PL/SQL, Python, Excel, Power BI/DAX, Gen AI, React, Node.js, Java, or system architecture question, give a clear, accurate technical answer with clean working code examples.',
    '4. If they ask in Tamil / Tanglish or English, reply clearly in a matching easy-to-understand way.',
    '',
    'Live CoderHarbor Catalog:',
    catalogContext,
  ].join('\n');

  const trimmedHistory = (Array.isArray(history) ? history : [])
    .slice(-6)
    .filter((m) => m && typeof m.content === 'string' && m.content.trim())
    .map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content.slice(0, 1200),
    }));

  // 1. Google Gemini API
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  if (geminiKey) {
    const model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
    const contents = [
      ...trimmedHistory.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      })),
      { role: 'user', parts: [{ text: prompt }] },
    ];
    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents,
            generationConfig: { temperature: 0.35, maxOutputTokens: 1024 },
          }),
          signal: AbortSignal.timeout(12000),
        }
      );
      if (resp.ok) {
        const data = await resp.json();
        const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim();
        if (text) return { answer: text, provider: `Gemini (${model})` };
      }
    } catch {
      /* fall through to next provider */
    }
  }

  // 2. OpenAI-compatible providers (Groq / OpenAI / OpenRouter)
  const openaiProviders = [
    process.env.GROQ_API_KEY?.trim() && {
      name: 'Groq',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      key: process.env.GROQ_API_KEY.trim(),
      model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
    },
    process.env.OPENAI_API_KEY?.trim() && {
      name: 'OpenAI',
      url: 'https://api.openai.com/v1/chat/completions',
      key: process.env.OPENAI_API_KEY.trim(),
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    },
    process.env.OPENROUTER_API_KEY?.trim() && {
      name: 'OpenRouter',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      key: process.env.OPENROUTER_API_KEY.trim(),
      model: process.env.OPENROUTER_MODEL || 'openai/gpt-4o-mini',
    },
  ].filter(Boolean);

  for (const prov of openaiProviders) {
    try {
      const resp = await fetch(prov.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${prov.key}`,
        },
        body: JSON.stringify({
          model: prov.model,
          temperature: 0.35,
          max_tokens: 1024,
          messages: [
            { role: 'system', content: systemPrompt },
            ...trimmedHistory,
            { role: 'user', content: prompt },
          ],
        }),
        signal: AbortSignal.timeout(12000),
      });
      if (resp.ok) {
        const data = await resp.json();
        const text = data?.choices?.[0]?.message?.content?.trim();
        if (text) return { answer: text, provider: `${prov.name} (${prov.model})` };
      }
    } catch {
      /* continue */
    }
  }

  return null;
};

const KNOWLEDGE_TOPICS = [
  {
    match: /\b(sql|join|inner join|left join|group by|duplicate|having|subquery|cte|window function|rank|dense_rank)\b/i,
    domain: 'SQL & Relational Databases',
    buildAnswer: (q) => {
      if (/\bduplicate/i.test(q)) {
        return `To **find or remove duplicate rows in SQL**, group by the key column(s) and check \`HAVING COUNT(*) > 1\`, or use \`ROW_NUMBER()\`:

\`\`\`sql
-- 1. Find duplicates
SELECT email, COUNT(*) AS cnt
FROM users
GROUP BY email
HAVING COUNT(*) > 1;

-- 2. Keep latest row using CTE + ROW_NUMBER
WITH ranked AS (
  SELECT id, email, ROW_NUMBER() OVER (PARTITION BY email ORDER BY id DESC) AS rn
  FROM users
)
DELETE FROM users
WHERE id IN (SELECT id FROM ranked WHERE rn > 1);
\`\`\``;
      }
      if (/\bjoin\b/i.test(q)) {
        return `**SQL JOIN Types:**
- \`INNER JOIN\`: Returns only rows with matching keys in **both** tables.
- \`LEFT JOIN\`: Returns **all** rows from the left table + matching right rows (\`NULL\` if no match).
- \`RIGHT JOIN\`: Returns all rows from the right table + matching left rows.

\`\`\`sql
SELECT c.name, o.id AS order_id, o.total
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id;
\`\`\``;
      }
      return `**SQL Query Structure Execution Order:**
1. \`FROM\` / \`JOIN\` — Combine source tables
2. \`WHERE\` — Filter individual rows
3. \`GROUP BY\` + aggregates (\`SUM\`, \`COUNT\`, \`AVG\`)
4. \`HAVING\` — Filter grouped aggregates
5. \`SELECT\` -> \`ORDER BY\` -> \`LIMIT\`

\`\`\`sql
SELECT department, COUNT(*) AS staff_count, AVG(salary) AS avg_sal
FROM employees
WHERE status = 'ACTIVE'
GROUP BY department
HAVING COUNT(*) >= 3
ORDER BY avg_sal DESC;
\`\`\``;
    },
  },
  {
    match: /\b(pl\/?sql|cursor|trigger|stored procedure|dbms_output|exception)\b/i,
    domain: 'PL/SQL',
    buildAnswer: () => `In **PL/SQL**, code is organized into blocks with \`DECLARE\`, \`BEGIN\`, \`EXCEPTION\`, and \`END;\`:

\`\`\`sql
DECLARE
  v_total NUMBER := 0;
BEGIN
  SELECT COUNT(*) INTO v_total FROM employees;
  DBMS_OUTPUT.PUT_LINE('Total Employees: ' || v_total);
EXCEPTION
  WHEN NO_DATA_FOUND THEN
    DBMS_OUTPUT.PUT_LINE('No records found.');
END;
/\`\`\``,
  },
  {
    match: /\b(dax|power\s*bi|pbix|pbip|model\.bim|calculate|yoy|year over year|measure)\b/i,
    domain: 'Power BI & DAX',
    buildAnswer: (q) => {
      if (/\byoy|growth|previous|sameperiodlastyear\b/i.test(q)) {
        return `To compute **Year-over-Year (YoY) Growth in Power BI DAX**, make sure you have a Calendar/Date table marked as Date table, then create:

\`\`\`dax
Total Revenue = SUM(FactSales[Amount])

Prior Year Revenue =
CALCULATE(
    [Total Revenue],
    SAMEPERIODLASTYEAR('DimDate'[Date])
)

YoY Growth % =
DIVIDE(
    [Total Revenue] - [Prior Year Revenue],
    [Prior Year Revenue],
    0
)
\`\`\``;
      }
      return `Key **Power BI & DAX Concepts**:
- **Measures** calculate dynamically based on filter context (cards, slicers, charts).
- **\`CALCULATE(expression, filter1, ...)\`** modifies the filter context.
- **\`DIVIDE(num, den, 0)\`** prevents division-by-zero errors.

\`\`\`dax
Active Customers = CALCULATE(DISTINCTCOUNT(FactSales[CustomerId]), DimCustomer[Status] = "ACTIVE")
\`\`\``;
    },
  },
  {
    match: /\b(excel|xlsx|vlookup|xlookup|pivot|pandas|openpyxl|dataframe|csv|matplotlib|seaborn)\b/i,
    domain: 'Python Data Analysis & Excel',
    buildAnswer: (q) => {
      if (/\bvlookup|xlookup|excel\b/i.test(q) && !/\bpython|pandas\b/i.test(q)) {
        return `**Excel Lookup & Summary Formulas:**
- **\`XLOOKUP\`** (modern replacement for \`VLOOKUP\`):
  \`=XLOOKUP(A2, Products!A:A, Products!C:C, "Not Found")\`
- **\`SUMIFS\`**: Sum values matching multiple criteria:
  \`=SUMIFS(Sales!D:D, Sales!B:B, "South", Sales!C:C, ">=2026-01-01")\`
- In CoderHarbor's Data Analyst runner, upload/open any \`.xlsx\` or \`.csv\` file and click **Run Code** to preview sheets, formulas, and column statistics visually.`;
      }
      return `To **analyze Excel/CSV data and plot charts in Python**:

\`\`\`python
import pandas as pd
import matplotlib.pyplot as plt

df = pd.read_excel("sales_data.xlsx")  # or pd.read_csv("data.csv")
summary = df.groupby("Category")["Revenue"].sum().sort_values(ascending=False)
print(summary)

summary.plot(kind="bar", title="Revenue by Category")
plt.tight_layout()
plt.show()
\`\`\``;
    },
  },
  {
    match: /\b(gen\s*ai|rag|langchain|streamlit|llm|openai|gemini|embedding|vector)\b/i,
    domain: 'Generative AI & RAG',
    buildAnswer: () => `A clean **RAG (Retrieval-Augmented Generation)** architecture consists of:
1. **Ingestion**: Split documents into chunks -> compute embeddings -> store in a vector index (FAISS / Chroma / pgvector).
2. **Retrieval**: Embed the user's question -> fetch top-k relevant chunks.
3. **Generation**: Pass retrieved context + question to the LLM with instructions to cite facts and avoid hallucination.

In CoderHarbor, Gen AI Streamlit apps run interactively inside the built-in **Live Gen AI App Preview** right below the terminal.`,
  },
  {
    match: /\b(react|useeffect|usestate|tailwind|vite|frontend|hook|hooks|jsx)\b/i,
    domain: 'React & Frontend',
    buildAnswer: () => `**Core React Hooks Pattern:**
- \`useState(initial)\`: Stores component UI state and triggers re-renders on updates.
- \`useEffect(fn, [deps])\`: Runs side effects (API calls, subscriptions, timers) and returns a cleanup function to prevent memory leaks.

\`\`\`jsx
useEffect(() => {
  const controller = new AbortController();
  fetch('/api/items', { signal: controller.signal })
    .then((r) => r.json())
    .then(setItems);
  return () => controller.abort();
}, []);
\`\`\``,
  },
  {
    match: /\b(jwt|auth|authentication|bcrypt|express|node\.?js|prisma|postgres|postgresql|api|cors)\b/i,
    domain: 'Node.js, Express, JWT & PostgreSQL',
    buildAnswer: () => `**Express + JWT Auth & Prisma Pattern:**
1. Hash passwords with \`bcryptjs\` (\`bcrypt.hash(password, 10)\`) — never store plaintext passwords.
2. Issue signed JWTs (` + '`jwt.sign({ userId, role }, secret, { expiresIn: "7d" })`' + `) and validate via \`Authorization: Bearer <token>\` middleware.
3. Use parameterized Prisma queries (\`prisma.model.findMany(...)\`) for SQL injection protection.`,
  },
  {
    match: /\b(python|list comprehension|decorator|async|venv|pip|requirements\.txt)\b/i,
    domain: 'Python Engineering',
    buildAnswer: () => `**Python Environment & Best Practices:**
- Create an isolated virtual environment: \`python -m venv venv\`
- Install project dependencies: \`pip install -r requirements.txt\`
- List comprehension example: \`squares = [x * x for x in range(10) if x % 2 == 0]\``,
  },
  {
    match: /\b(java|spring|jvm|oop|inheritance|polymorphism|interface|abstract)\b/i,
    domain: 'Java & OOP',
    buildAnswer: () => `**4 Pillars of OOP (Java):**
1. **Encapsulation**: Keep fields \`private\` and expose controlled getters/setters.
2. **Abstraction**: Hide implementation behind \`interface\` or \`abstract class\`.
3. **Inheritance**: Reuse shared behavior via \`extends\`.
4. **Polymorphism**: Override methods (\`@Override\`) so a parent reference invokes child behavior at runtime.`,
  },
  {
    match: /\b(docker|nginx|git|deploy|aapanel|ci\/cd|pm2)\b/i,
    domain: 'DevOps & Deployment',
    buildAnswer: () => `**Deployment Checklist:**
1. Pull latest code: \`git pull origin main\`
2. Install dependencies cleanly & run \`npm run build\` for the Vite frontend bundle.
3. Configure Nginx reverse proxy (\`/api\` -> Node backend port, \`/\` -> static \`dist/\`), and restart the Node process manager cleanly.`,
  },
];

const fetchWikipediaSummary = async (prompt = '') => {
  const keywords = extractQueryKeywords(prompt);
  if (keywords.length === 0) return null;
  const topic = keywords.slice(0, 3).join('_');
  try {
    const resp = await fetch(
      `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(topic)}`,
      {
        headers: { Accept: 'application/json', 'User-Agent': 'CoderHarbor-Copilot/1.0' },
        signal: AbortSignal.timeout(4000),
      }
    );
    if (!resp.ok) return null;
    const data = await resp.json();
    if (data?.extract && data.type !== 'disambiguation') {
      return {
        answer: `**${data.title}**\n\n${data.extract}`,
        domain: 'General Reference (Wikipedia)',
      };
    }
  } catch {
    return null;
  }
  return null;
};

export const answerCopilotQuestion = async ({ prompt, history = [], allProducts = [], options = {} }) => {
  const cleanPrompt = String(prompt || '').trim();
  const lower = cleanPrompt.toLowerCase();

  // Score catalog products cleanly (0 if nothing matches)
  const scored = scoreCatalogProducts(allProducts, cleanPrompt, options);
  const relevantMatches = scored.filter((p) => p.rawRelevance > 0).slice(0, 4);

  const catalogLines =
    allProducts.slice(0, 30).map((p) => {
      const techs = (p.technologies || []).map((t) => t.technology?.name || t.name).filter(Boolean).join(', ');
      const priceLabel = p.isFree ? 'FREE' : `$${Number(p.price || 0)}`;
      const previewLabel = p.previewStatus === 'READY' ? 'Live Preview Ready' : 'Preview Pending';
      return `- "${p.title}" (slug: ${p.slug}, category: ${p.category?.name || 'General'}, stack: ${techs || 'N/A'}, price: ${priceLabel}, ${previewLabel}): ${p.shortDescription}`;
    }).join('\n') || '(No published marketplace products yet.)';

  // 1. Try real LLM provider first if API key is configured in backend/.env
  const llmRes = await callLlmProvider({ prompt: cleanPrompt, history, catalogContext: catalogLines });
  if (llmRes) {
    return {
      answer: llmRes.answer,
      detectedDomain: relevantMatches[0]?.category?.name || llmRes.provider,
      aiConfidence: relevantMatches[0]?.aiMatchScore ? `${relevantMatches[0].aiMatchScore}%` : 'LLM Direct',
      matches: relevantMatches,
      provider: llmRes.provider,
    };
  }

  // 2. Casual chat / greeting / thanks handling
  if (/^(hi+|hello+|hey+|hai+|yo|hii+|vanakkam|namaste|good\s+(morning|afternoon|evening))[\s!.,?]*$/i.test(cleanPrompt)) {
    return {
      answer: `Hey! How can I help you today? You can ask me coding questions (SQL, Python, Power BI, Excel, React, Node.js, Java), math, general questions, or ask about projects in CoderHarbor.`,
      detectedDomain: 'Chat',
      aiConfidence: '100%',
      matches: [],
      provider: 'CoderHarbor Chat',
    };
  }

  if (/^(how\s+are\s+you|how\s+r\s+u|hru|epdi\s+iruka|eppadi\s+irukinga|what'?s\s+up|sup)[\s!.,?]*$/i.test(cleanPrompt)) {
    return {
      answer: `I'm doing great, thanks for asking! What would you like help with today?`,
      detectedDomain: 'Chat',
      aiConfidence: '100%',
      matches: [],
      provider: 'CoderHarbor Chat',
    };
  }

  if (/^(thanks?|thank\s+you|thx|ty|ok+|okay+|cool|nice|great|super|nandri|superb)[\s!.,?]*$/i.test(cleanPrompt)) {
    return {
      answer: `You're welcome! Let me know anytime if you want to ask something else.`,
      detectedDomain: 'Chat',
      aiConfidence: '100%',
      matches: [],
      provider: 'CoderHarbor Chat',
    };
  }

  if (/^(who\s+are\s+you|what\s+is\s+your\s+name|what\s+can\s+you\s+do|help)[\s!.,?]*$/i.test(cleanPrompt)) {
    return {
      answer: `I'm **Harbor AI**, your chat assistant on CoderHarbor.\n\nYou can chat with me about:\n- Coding & Data Analytics (Python, SQL, Power BI DAX, Excel, React, Node.js, Java)\n- Math & quick concept lookups\n- Finding free or paid projects from our **${allProducts.length}** marketplace project(s)`,
      detectedDomain: 'Chat',
      aiConfidence: '100%',
      matches: [],
      provider: 'CoderHarbor Chat',
    };
  }

  // 3. Math calculation
  const mathAns = safeEvaluateMath(cleanPrompt);
  if (mathAns) {
    return {
      answer: `Calculation Result:\n\n${mathAns}`,
      detectedDomain: 'Mathematics',
      aiConfidence: '100%',
      matches: [],
      provider: 'CoderHarbor Math Evaluator',
    };
  }

  // 4. Platform how-to / catalog / pricing questions
  const isCatalogIntent =
    /\b(catalog|marketplace|free\s+project|all\s+project|list\s+project|available\s+project|what\s+project|which\s+project|price|pricing|cost|how\s+much|download|preview|sandbox|license|buy)\b/i.test(
      lower
    );

  if (isCatalogIntent || (relevantMatches.length > 0 && /\b(project|template|app|system|portal|saas|kit|lms|erp|billing)\b/i.test(lower))) {
    const freeList = scored.filter((p) => p.isFree);
    if (/\bfree\b/i.test(lower) && freeList.length > 0 && relevantMatches.length === 0) {
      const names = freeList.slice(0, 6).map((p) => `- **${p.title}** (${p.category?.name || 'General'})`).join('\n');
      return {
        answer: `Here are the **${freeList.length} free project(s)** currently published in CoderHarbor:\n\n${names}\n\nClick **Inspect** on any card below to view details, live preview, or download.`,
        detectedDomain: 'CoderHarbor Catalog (Free)',
        aiConfidence: '98%',
        matches: freeList.slice(0, 4).map((p) => ({ ...p, aiMatchScore: 98 })),
        provider: 'CoderHarbor Catalog Engine',
      };
    }

    if (relevantMatches.length > 0) {
      const listText = relevantMatches
        .map((m) => {
          const stack = m.technologies.map((t) => t.name).filter(Boolean).join(', ');
          return `- **${m.title}** (${m.isFree ? 'FREE' : `₹${m.price}`}${stack ? ` • ${stack}` : ''}) — ${m.shortDescription}`;
        })
        .join('\n');
      return {
        answer: `Found **${relevantMatches.length} matching project(s)** for "${cleanPrompt}":\n\n${listText}\n\nClick any project card below to view details or open its preview.`,
        detectedDomain: relevantMatches[0].category?.name || 'Marketplace Catalog',
        aiConfidence: `${relevantMatches[0].aiMatchScore}%`,
        matches: relevantMatches,
        provider: 'CoderHarbor Catalog Engine',
      };
    }

    if (allProducts.length === 0) {
      return {
        answer: 'There are no published projects in CoderHarbor right now.',
        detectedDomain: 'CoderHarbor Catalog',
        aiConfidence: '100%',
        matches: [],
        provider: 'CoderHarbor Catalog Engine',
      };
    }

    const sampleTitles = allProducts.slice(0, 5).map((p) => `- **${p.title}** (${p.isFree ? 'FREE' : `₹${Number(p.price)}`})`).join('\n');
    return {
      answer: `I didn't find an exact match for "${cleanPrompt}", but here are the available projects (**${allProducts.length} total**):\n\n${sampleTitles}`,
      detectedDomain: 'CoderHarbor Catalog',
      aiConfidence: '85%',
      matches: scored.slice(0, 3).map((p) => ({ ...p, aiMatchScore: Math.max(70, p.aiMatchScore) })),
      provider: 'CoderHarbor Catalog Engine',
    };
  }

  // 5. Built-in Technical Knowledge Responder
  for (const topic of KNOWLEDGE_TOPICS) {
    if (topic.match.test(cleanPrompt)) {
      return {
        answer: topic.buildAnswer(cleanPrompt),
        detectedDomain: topic.domain,
        aiConfidence: '95%',
        matches: relevantMatches,
        provider: 'CoderHarbor Engineering Assistant',
      };
    }
  }

  // 6. General Reference Lookup (Wikipedia instant summary for factual/concept queries)
  const wiki = await fetchWikipediaSummary(cleanPrompt);
  if (wiki) {
    return {
      answer: wiki.answer,
      detectedDomain: wiki.domain,
      aiConfidence: '90%',
      matches: relevantMatches,
      provider: 'Reference Lookup',
    };
  }

  // 7. Honest fallback if neither catalog match, technical rule, nor reference found (and no LLM key set)
  if (relevantMatches.length > 0) {
    const names = relevantMatches.map((m) => `- **${m.title}** — ${m.shortDescription}`).join('\n');
    return {
      answer: `Here is what matches "${cleanPrompt}" in CoderHarbor:\n\n${names}`,
      detectedDomain: relevantMatches[0].category?.name || 'Marketplace Catalog',
      aiConfidence: `${relevantMatches[0].aiMatchScore}%`,
      matches: relevantMatches,
      provider: 'CoderHarbor Catalog Engine',
    };
  }

  return {
    answer: `I don't have an exact built-in answer for "${cleanPrompt}" in offline mode yet.\n\nYou can ask me about **SQL, Power BI DAX, Excel, Python, React, Node.js, Java**, math calculations, or CoderHarbor projects. (For unlimited open-ended AI chat on any topic, add ` + '`GEMINI_API_KEY`' + ` or ` + '`OPENAI_API_KEY`' + ` to ` + '`backend/.env`' + `.)`,
    detectedDomain: 'General Query',
    aiConfidence: 'N/A',
    matches: [],
    provider: 'CoderHarbor Chat',
  };
};
