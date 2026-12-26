import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const MAUTIC_TOOLS = {
  search: "search_contacts",
  get: "get_contact",
  create: "create_contact",
  update: "update_contact",
  tags: "list_tags",
  addTags: "add_contact_tags",
} as const;

const CONTACT_FIELDS = ["email", "firstName", "lastName", "phone", "company", "position"] as const;
type ContactField = (typeof CONTACT_FIELDS)[number];
export type ContactInput = Partial<Record<ContactField, string>>;

export class MauticUnavailableError extends Error {
  constructor() {
    super("Mautic contact service is unavailable");
    this.name = "MauticUnavailableError";
  }
}

export class MauticUpstreamError extends Error {
  constructor() {
    super("Mautic request failed");
    this.name = "MauticUpstreamError";
  }
}

export class MauticDuplicateContactError extends Error {
  constructor() {
    super("A contact with this email already exists");
    this.name = "MauticDuplicateContactError";
  }
}

export interface MauticContactsService {
  search(search?: string): Promise<unknown>;
  get(id: number): Promise<unknown>;
  create(contact: ContactInput): Promise<unknown>;
  update(id: number, contact: ContactInput): Promise<unknown>;
  tags(search?: string): Promise<unknown>;
  addTags(contactId: number, tags: string[]): Promise<unknown>;
}

export function createMauticContactsService(options: {
  token?: string;
  url?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): MauticContactsService {
  const token = options.token?.trim() ?? "";
  const url = options.url?.trim() || "http://mantic-mcp-host-bridge:8090/mcp";
  const timeoutMs = options.timeoutMs ?? 5_000;
  const fetchImpl = options.fetchImpl ?? fetch;

  async function call(name: (typeof MAUTIC_TOOLS)[keyof typeof MAUTIC_TOOLS], args: Record<string, unknown>) {
    if (!token) throw new MauticUnavailableError();
    const client = new Client(
      { name: "zar-i-szlif-product-host", version: "0.2.0" },
      { capabilities: {} },
    );
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: (input, init = {}) => fetchImpl(input, {
        ...init,
        signal: init.signal ?? AbortSignal.timeout(timeoutMs),
      }),
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
    });
    try {
      await client.connect(transport);
      const result = await client.callTool(
        { name, arguments: args },
        undefined,
        { timeout: timeoutMs, resetTimeoutOnProgress: false },
      );
      if (result.isError) throw new MauticUpstreamError();
      return { content: result.content, structuredContent: result.structuredContent };
    } catch {
      throw new MauticUpstreamError();
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  return {
    search: (search) => call(MAUTIC_TOOLS.search, { ...(search ? { search } : {}), limit: 50 }),
    get: (id) => call(MAUTIC_TOOLS.get, { id }),
    async create(contact) {
      if (contact.email) {
        // shortcut: concurrent email preflights can race until Mautic enforces unique email.
        const existing = await call(MAUTIC_TOOLS.get, { email: contact.email });
        const content = existing.content;
        const text = (Array.isArray(content) ? content : [])
          .map((entry) => entry.type === "text" && "text" in entry && typeof entry.text === "string" ? entry.text : "")
          .join("\n");
        if (!/no contact found with email/i.test(text)) {
          if (!text) throw new MauticUpstreamError();
          throw new MauticDuplicateContactError();
        }
      }
      return call(MAUTIC_TOOLS.create, contact);
    },
    update: (id, contact) => call(MAUTIC_TOOLS.update, { id, ...contact }),
    tags: (search) => call(MAUTIC_TOOLS.tags, { ...(search ? { search } : {}), limit: 200 }),
    addTags: (contactId, tags) => call(MAUTIC_TOOLS.addTags, { contactId, tags }),
  };
}
