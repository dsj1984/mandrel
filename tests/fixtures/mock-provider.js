import { ITicketingProvider } from '../../.agents/scripts/lib/ITicketingProvider.js';

/**
 * Standardized Mock Ticketing Provider for testing.
 * Supports state mutations.
 */
export class MockProvider extends ITicketingProvider {
  constructor({ tickets = {} } = {}) {
    super();
    this.tickets = tickets;
    this.updates = [];
    this.comments = [];
    this.labelsEnsured = [];
    this.fieldsEnsured = [];
  }

  async getTicket(id) {
    if (!this.tickets[id]) throw new Error(`Ticket #${id} not found in mock`);
    return JSON.parse(JSON.stringify(this.tickets[id])); // Clone
  }

  async updateTicket(id, mutations) {
    this.updates.push({ id, mutations });
    const ticket = this.tickets[id];
    if (!ticket) return;

    if (mutations.labels) {
      const rm = mutations.labels.remove || [];
      const add = mutations.labels.add || [];
      let current = ticket.labels.filter((l) => !rm.includes(l));
      current = [...new Set([...current, ...add])];
      ticket.labels = current;
    }

    if (mutations.body !== undefined) {
      ticket.body = mutations.body;
    }

    if (mutations.state) {
      ticket.state = mutations.state;
    }
  }

  async postComment(id, payload) {
    this.comments.push({ id, payload });
  }

  async ensureLabels(labels) {
    this.labelsEnsured.push(...labels);
  }

  async ensureProjectFields(fields) {
    this.fieldsEnsured.push(...fields);
  }

  async graphql(_query, _variables) {
    // Basic mock for GraphQL if needed
    return {};
  }
}
