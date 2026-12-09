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
      const output = memories.map((memory) => `[${memory.category}${memory.scope ? ` | ${memory.scope}` : ''}] ${memory.title} (ID ${memory.id})\n${memory.content}`).join('\n\n');
      const capped = output.length > 6_500 ? `${output.slice(0, 6_500)}\n\n[Output capped. Narrow the query to retrieve more precisely.]` : output;
      return { content: [{ type: 'text', text: `Active memory file: ${active.fileName}\nRetrieved ${memories.length} memor${memories.length === 1 ? 'y' : 'ies'}.\n\n${capped}` }] };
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
