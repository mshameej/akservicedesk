// Service desk virtual agent.
// With an Anthropic credential configured it uses Claude with tools that act on this
// app's own database (knowledge base search, ticket creation, status lookups).
// Without one it falls back to a rule-based assistant so the widget always works.
import Anthropic from '@anthropic-ai/sdk';
import { config } from './config.js';
import { run, now, all } from './db.js';
import { searchKb } from './kb.js';
import {
  createTicket, getTicket, listTickets, addComment, parseTicketNumber, PRIORITIES, TYPES,
} from './tickets.js';

const hasCredential = !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
export const aiEnabled = config.ai.enabled === 'true' || (config.ai.enabled === 'auto' && hasCredential);
const client = aiEnabled ? new Anthropic() : null;

const MAX_TOOL_ROUNDS = 6;
const MAX_TURNS = 30; // after this many user turns, start a fresh conversation
const IDLE_MS = 60 * 60 * 1000;

// In-memory conversation state per user. Full content blocks are kept (not just text)
// so tool calls and thinking blocks are replayed unchanged on the next request.
const conversations = new Map();

function getConversation(userId) {
  const c = conversations.get(userId);
  if (c && Date.now() - c.updated < IDLE_MS && c.turns < MAX_TURNS) return c;
  const fresh = { messages: [], turns: 0, updated: Date.now(), state: null };
  conversations.set(userId, fresh);
  return fresh;
}

export function resetConversation(userId) { conversations.delete(userId); }

const logChat = (userId, role, text, ticketId = null) => run(
  'INSERT INTO chat_log (user_id, role, text, ticket_id, created_at) VALUES (?,?,?,?,?)', userId, role, text, ticketId, now());

const categoryNames = () => all('SELECT name FROM categories ORDER BY name').map((c) => c.name);
const categoryId = (name) => all('SELECT id, name FROM categories')
  .find((c) => c.name.toLowerCase() === String(name || '').toLowerCase())?.id ?? null;

// ---------------------------------------------------------------- tools
function buildTools() {
  return [
    {
      name: 'search_knowledge_base',
      description: 'Search the company IT knowledge base for self-help articles. Use this first for any how-to question or common problem before suggesting a ticket.',
      strict: true,
      input_schema: {
        type: 'object', additionalProperties: false, required: ['query'],
        properties: { query: { type: 'string', description: 'Keywords describing the problem, e.g. "vpn disconnects"' } },
      },
    },
    {
      name: 'create_ticket',
      description: 'Create a service desk ticket on behalf of the signed-in user. Only call this after the user has agreed to raise a ticket and you have a clear description of the problem or request.',
      strict: true,
      input_schema: {
        type: 'object', additionalProperties: false,
        required: ['subject', 'description', 'priority', 'type', 'category'],
        properties: {
          subject: { type: 'string', description: 'Short summary, max ~80 characters' },
          description: { type: 'string', description: 'Full details: symptoms, error messages, what was already tried, business impact' },
          priority: { type: 'string', enum: PRIORITIES, description: 'Critical = many users or business stopped; High = one user fully blocked; Medium = degraded/workaround exists; Low = minor or request' },
          type: { type: 'string', enum: TYPES },
          category: { type: 'string', enum: categoryNames() },
        },
      },
    },
    {
      name: 'get_ticket_status',
      description: "Look up the status, assignee and latest public update of one of the user's tickets.",
      strict: true,
      input_schema: {
        type: 'object', additionalProperties: false, required: ['ticket_number'],
        properties: { ticket_number: { type: 'string', description: `Ticket reference such as ${config.ticketPrefix}-1042` } },
      },
    },
    {
      name: 'list_my_tickets',
      description: "List the signed-in user's open tickets and most recent closed ones.",
      strict: true,
      input_schema: { type: 'object', additionalProperties: false, properties: {}, required: [] },
    },
    {
      name: 'add_comment_to_ticket',
      description: "Add the user's update or extra information to one of their existing tickets.",
      strict: true,
      input_schema: {
        type: 'object', additionalProperties: false, required: ['ticket_number', 'message'],
        properties: { ticket_number: { type: 'string' }, message: { type: 'string' } },
      },
    },
  ];
}

function runTool(name, input, user, actions) {
  const ownTicket = (num) => {
    const id = parseTicketNumber(num);
    const t = id ? getTicket(id) : null;
    if (!t || (user.role === 'requester' && t.requester_id !== user.id)) return null;
    return t;
  };
  switch (name) {
    case 'search_knowledge_base': {
      const hits = searchKb(input.query, { limit: 3 });
      if (!hits.length) return 'No matching knowledge base articles found.';
      for (const h of hits) actions.push({ type: 'article', id: h.id, title: h.title, url: `/portal/kb/${h.id}` });
      return JSON.stringify(hits.map((h) => ({ title: h.title, url: `/portal/kb/${h.id}`, content: h.body.slice(0, 3000) })));
    }
    case 'create_ticket': {
      const t = createTicket({
        subject: input.subject, description: `${input.description}\n\n(Raised via virtual agent chat)`,
        priority: input.priority, type: input.type, categoryId: categoryId(input.category),
        requesterId: user.id, source: 'chat',
      });
      actions.push({ type: 'ticket', id: t.id, number: t.number, url: `/portal/tickets/${t.id}` });
      logChat(user.id, 'system', `Created ${t.number}`, t.id);
      return JSON.stringify({ created: true, number: t.number, priority: t.priority, assigned_team_member: t.assignee_name || 'queue', response_target: t.response_due });
    }
    case 'get_ticket_status': {
      const t = ownTicket(input.ticket_number);
      if (!t) return 'Ticket not found, or it does not belong to this user.';
      const last = all(`SELECT c.body, c.created_at, u.name FROM comments c JOIN users u ON u.id = c.author_id
        WHERE c.ticket_id = ? AND c.is_internal = 0 ORDER BY c.created_at DESC LIMIT 1`, t.id)[0];
      actions.push({ type: 'ticket', id: t.id, number: t.number, url: `/portal/tickets/${t.id}` });
      return JSON.stringify({
        number: t.number, subject: t.subject, status: t.status, priority: t.priority, assignee: t.assignee_name || 'Not yet assigned',
        created: t.created_at, resolution_target: t.resolution_due, sla: t.sla.resolution.label,
        latest_update: last ? { by: last.name, at: last.created_at, text: last.body.slice(0, 800) } : null,
      });
    }
    case 'list_my_tickets': {
      const { rows } = listTickets({ requesterId: user.id }, { limit: 10 });
      if (!rows.length) return 'The user has no tickets.';
      return JSON.stringify(rows.map((t) => ({ number: t.number, subject: t.subject, status: t.status, priority: t.priority, updated: t.updated_at })));
    }
    case 'add_comment_to_ticket': {
      const t = ownTicket(input.ticket_number);
      if (!t) return 'Ticket not found, or it does not belong to this user.';
      addComment({ ticketId: t.id, authorId: user.id, body: `${input.message}\n\n(Added via virtual agent chat)`, source: 'chat' });
      actions.push({ type: 'ticket', id: t.id, number: t.number, url: `/portal/tickets/${t.id}` });
      return `Comment added to ${t.number}.`;
    }
    default:
      return `Unknown tool ${name}`;
  }
}

function systemPrompt() {
  return `You are the virtual agent for ${config.companyName}'s ${config.deskName}. You help employees solve IT problems and raise or follow up on service requests.

How to help:
- For a problem or how-to question, search the knowledge base first and walk the user through the relevant steps in your own words. Link the article as a markdown link using its url.
- If self-help does not apply or does not work, offer to raise a ticket. Before creating it, make sure you know what is wrong, any error message, and the impact (just them, or a team). Ask at most two short clarifying questions at a time. Confirm the summary with the user, then create the ticket and give them the reference number.
- For "what is happening with my ticket", use the ticket tools. Never reveal internal notes; you only see public updates.
- Security incidents (phishing clicked, suspected compromise, lost device) are urgent: tell the user to disconnect from the network if malware is suspected, and raise a High or Critical ticket straight away.
- You cannot reset passwords, grant access or change systems yourself; raise a ticket for those.

Style: friendly, professional and concise. Short paragraphs or numbered steps. Use plain markdown (bold, lists, links) only. Do not invent policies, phone numbers or URLs that tools did not give you.`;
}

async function aiReply(user, convo, text) {
  const startLen = convo.messages.length;
  convo.messages.push({ role: 'user', content: text });
  const actions = [];
  const system = [
    { type: 'text', text: systemPrompt() },
    { type: 'text', text: `Signed-in user: ${user.name} <${user.email}>, department: ${user.department || 'unknown'}, role: ${user.role}. Current time: ${new Date().toUTCString()}.` },
  ];
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    let response;
    try {
      response = await client.beta.messages.create({
        model: config.ai.model,
        max_tokens: 8000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: 'low' },
        cache_control: { type: 'ephemeral' },
        system,
        tools: buildTools(),
        messages: convo.messages,
      });
    } catch (err) {
      // Drop this turn's messages so the stored history stays valid, then let chat() fall back.
      convo.messages.splice(startLen);
      if (err instanceof Anthropic.AuthenticationError) console.error('[chat] Anthropic authentication failed: check ANTHROPIC_API_KEY');
      else if (err instanceof Anthropic.RateLimitError) console.error('[chat] Anthropic rate limit hit');
      else if (err instanceof Anthropic.APIError) console.error(`[chat] Anthropic API error ${err.status ?? '(network)'}: ${err.message}`);
      else console.error('[chat] AI error:', err.message);
      throw err;
    }

    if (response.stop_reason === 'refusal') {
      convo.messages.pop();
      return { reply: "I'm not able to help with that request here. If you need assistance, I can raise a ticket for a member of the service desk team.", actions };
    }

    convo.messages.push({ role: 'assistant', content: response.content });

    if (response.stop_reason !== 'tool_use') {
      const reply = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      return { reply: reply || 'How else can I help?', actions };
    }

    const results = [];
    for (const block of response.content) {
      if (block.type !== 'tool_use') continue;
      let content;
      let isError = false;
      try {
        content = runTool(block.name, block.input || {}, user, actions);
      } catch (e) {
        content = `Error: ${e.message}`;
        isError = true;
      }
      results.push({ type: 'tool_result', tool_use_id: block.id, content, ...(isError ? { is_error: true } : {}) });
    }
    convo.messages.push({ role: 'user', content: results });
  }
  return { reply: "Sorry, I couldn't finish that. Could you rephrase, or shall I raise a ticket for you?", actions };
}

// ------------------------------------------------- rule-based fallback
function fallbackReply(user, convo, text) {
  const actions = [];
  const lower = text.toLowerCase();

  if (convo.state === 'awaiting_description') {
    convo.state = null;
    const subject = text.split(/[.!?\n]/)[0].slice(0, 80) || 'Request from chat';
    const t = createTicket({ subject, description: `${text}\n\n(Raised via virtual agent chat)`, requesterId: user.id, source: 'chat',
      priority: /urgent|critical|down|cannot work|can't work/.test(lower) ? 'High' : 'Medium' });
    actions.push({ type: 'ticket', id: t.id, number: t.number, url: `/portal/tickets/${t.id}` });
    logChat(user.id, 'system', `Created ${t.number}`, t.id);
    return { reply: `Done. I've raised **${t.number}** for you and ${t.assignee_name ? `assigned it to ${t.assignee_name}` : 'placed it in the queue'}. You'll get an email confirmation, and you can follow progress under **My requests**.`, actions };
  }

  const num = text.match(new RegExp(`${config.ticketPrefix}-\\d+`, 'i'));
  if (num) {
    const id = parseTicketNumber(num[0]);
    const t = id ? getTicket(id) : null;
    if (!t || (user.role === 'requester' && t.requester_id !== user.id)) return { reply: `I couldn't find ${num[0].toUpperCase()} among your requests.`, actions };
    actions.push({ type: 'ticket', id: t.id, number: t.number, url: `/portal/tickets/${t.id}` });
    return { reply: `**${t.number}** – ${t.subject}\n\nStatus: **${t.status}** · Priority: ${t.priority} · Assigned to: ${t.assignee_name || 'queue'}\nResolution target: ${t.sla.resolution.label}`, actions };
  }
  if (/\b(my (tickets|requests)|status)\b/.test(lower)) {
    const { rows } = listTickets({ requesterId: user.id, status: 'open' }, { limit: 5 });
    if (!rows.length) return { reply: "You don't have any open requests right now.", actions };
    return { reply: `Your open requests:\n${rows.map((t) => `- [${t.number}](/portal/tickets/${t.id}) ${t.subject} — **${t.status}**`).join('\n')}`, actions };
  }
  if (/\b(ticket|raise|log|create|agent|human|person|someone)\b/.test(lower)) {
    convo.state = 'awaiting_description';
    return { reply: 'Sure, I can raise a ticket. Please describe the problem in one message: what is happening, any error message, and how it affects your work.', actions };
  }
  if (/^(hi|hello|hey|good (morning|afternoon|evening))\b/.test(lower)) {
    return { reply: `Hello ${user.name.split(' ')[0]}! I'm the ${config.deskName} virtual agent. Describe your problem and I'll look for a fix, or type **raise a ticket** to contact the team, or a ticket number (e.g. ${config.ticketPrefix}-1001) to check its status.`, actions };
  }
  const hits = searchKb(text, { limit: 3 });
  if (hits.length) {
    for (const h of hits) actions.push({ type: 'article', id: h.id, title: h.title, url: `/portal/kb/${h.id}` });
    return { reply: `These articles may help:\n${hits.map((h) => `- [${h.title}](/portal/kb/${h.id})`).join('\n')}\n\nIf they don't solve it, type **raise a ticket**.`, actions };
  }
  convo.state = 'awaiting_description';
  return { reply: "I couldn't find a self-help article for that. Let me raise a ticket for you: please describe the problem in a bit more detail (what happens, any error message, and the impact).", actions };
}

export async function chat(user, text) {
  const message = String(text || '').trim().slice(0, 4000);
  if (!message) return { reply: 'Please type a message.', actions: [] };
  const convo = getConversation(user.id);
  convo.turns++;
  convo.updated = Date.now();
  logChat(user.id, 'user', message);
  let result;
  if (aiEnabled) {
    try {
      result = await aiReply(user, convo, message);
    } catch {
      // AI unavailable (bad key, outage, rate limit): keep helping with the rule-based assistant.
      result = fallbackReply(user, convo, message);
    }
  } else {
    result = fallbackReply(user, convo, message);
  }
  logChat(user.id, 'assistant', result.reply);
  return { ...result, ai: aiEnabled };
}

// -------------------------------------------- agent assist (staff only)
export async function draftReply(ticket, conversation) {
  if (!aiEnabled) throw new Error('AI assist needs an Anthropic API key (set ANTHROPIC_API_KEY).');
  const history = conversation.map((c) => `[${c.created_at}] ${c.author_name} (${c.author_role}${c.is_internal ? ', INTERNAL NOTE' : ''}):\n${c.body}`).join('\n\n');
  const kb = searchKb(`${ticket.subject} ${ticket.description}`, { limit: 3 });
  const response = await client.beta.messages.create({
    model: config.ai.model,
    max_tokens: 8000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low' },
    system: `You are an experienced IT service desk analyst at ${config.companyName}. Write the next public reply to the requester, ready to send: professional, warm, concise, with clear numbered steps where useful. Use relevant knowledge base content if it applies. Do not reveal internal notes. Do not include a subject line. Sign off as "${config.deskName}". Plain text only.`,
    messages: [{
      role: 'user',
      content: `Ticket ${ticket.number} (${ticket.priority}, ${ticket.type}, ${ticket.category || 'uncategorised'}, status ${ticket.status})
Requester: ${ticket.requester_name}
Subject: ${ticket.subject}

Description:
${ticket.description}

Conversation so far:
${history || '(none)'}

Possibly relevant knowledge base articles:
${kb.map((k) => `# ${k.title}\n${k.body.slice(0, 2000)}`).join('\n\n') || '(none)'}

Also, on the very last line, write "SUMMARY: " followed by a one-sentence internal summary of the ticket's current state.`,
    }],
  });
  if (response.stop_reason === 'refusal') throw new Error('The assistant could not draft a reply for this ticket.');
  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
  const m = text.match(/\n?SUMMARY:\s*(.+)\s*$/);
  return { draft: m ? text.slice(0, m.index).trim() : text, summary: m ? m[1].trim() : null };
}
