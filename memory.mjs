import * as z from 'zod/v4';
import { listMemoriesForModel, saveMemoryForModel } from './memory-store.mjs';

const categories = z.enum(['general', 'project', 'progress']);

export function registerMemoryTools(server) {
  server.registerTool('recall', {
    description: 'Retrieve relevant saved information from the memory file currently selected by the user in the Memory Dashboard. At the beginning of a new chat, recall once before answering. Use a concise topic query when relevant; omit query for an overview.',
    inputSchema: z.object({
      query: z.string().trim().max(200).optional(),
      category: categories.optional(),
      limit: z.number().int().min(1).max(12).default(8),
    }),
  }, async ({ query, category, limit }) => {
    try {
      const { active, memories } = listMemoriesForModel(query, category, limit);
      if (!memories.length) {
        return { content: [{ type: 'text', text: `Active memory file: ${active.fileName}. No matching memories were found.` }] };
      }
      const entries = [];
      let outputChars = 0;
      let omitted = 0;
      for (const memory of memories) {
        const entry = `[${memory.category}${memory.scope ? ` | ${memory.scope}` : ''}] ${memory.title} (ID ${memory.id})\n${memory.content}`;
        const extra = entry.length + (entries.length ? 2 : 0);
        if (outputChars + extra > 6_500) { omitted += 1; continue; }
        entries.push(entry);
        outputChars += extra;
      }
      const output = entries.join('\n\n');
      const note = omitted ? `\n\n${omitted} additional entr${omitted === 1 ? 'y was' : 'ies were'} omitted to keep the response within 6,500 characters. Narrow the query to retrieve them.` : '';
      return { content: [{ type: 'text', text: `Active memory file: ${active.fileName}\nRetrieved ${entries.length} memor${entries.length === 1 ? 'y' : 'ies'}.${note}\n\n${output}` }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: `Memory recall failed: ${error.message}` }] };
    }
  });

  server.registerTool('remember', {
    description: 'Save useful durable information to the memory file currently selected by the user. Reuse the same category, scope, and title for an existing topic so it is updated rather than duplicated. Do not save transcripts, hidden reasoning, credentials, or trivial temporary details.',
    inputSchema: z.object({
      category: categories,
      scope: z.string().trim().max(120).optional().default(''),
      title: z.string().trim().min(1).max(120),
      content: z.string().trim().min(1).max(6_000),
    }),
  }, async (input) => {
    try {
      const saved = saveMemoryForModel(input);
      return { content: [{ type: 'text', text: `${saved.saved === 'created' ? 'Saved' : 'Updated'} memory ${saved.id} in ${saved.fileName}: ${input.title}.` }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: `Memory save failed: ${error.message}` }] };
    }
  });
}
