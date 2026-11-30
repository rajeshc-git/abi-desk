import { describe, expect, it, vi } from 'vitest';
import {
  buildTicketSubject,
  extractEmailThreading,
  sendThreadedTicketMail,
} from './ticket.service';

function flushMailQueue(ms = 30): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Outbound Email Threading & Serialization (Acme dummy org)', () => {
  it('serializes concurrent ack, reply, and resolved emails on #ACME-1001 into one unbroken References chain', async () => {
    const ticketId = 'acme-ticket-1001';
    const ticketStore: Record<string, { customFields: Record<string, any> }> = {
      [ticketId]: {
        customFields: {
          organization: 'Acme Corp',
          emailMessageId: '<cust-1@acme.test>',
          emailReferences: ['<cust-1@acme.test>'],
        },
      },
    };

    const prismaClient = {
      ticket: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          const row = ticketStore[where.id];
          return row ? { customFields: structuredClone(row.customFields) } : null;
        }),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: { customFields: Record<string, any> } }) => {
          ticketStore[where.id] = { customFields: structuredClone(data.customFields) };
          return ticketStore[where.id];
        }),
      },
    };

    const sentPayloads: Array<{ tag: string; subject: string; inReplyTo?: string; references?: string[] | string }> = [];
    const messageIds = ['<ack-1@desk.test>', '<reply-1@desk.test>', '<resolved-1@desk.test>'];
    let sendIndex = 0;

    const mailService = {
      sendTicketMail: vi.fn(async (msg: any) => {
        // Simulate realistic async SMTP latency (ack slower than reply to test serialization)
        await new Promise((r) => setTimeout(r, sendIndex === 0 ? 12 : 3));
        sentPayloads.push({
          tag: msg.tag,
          subject: msg.subject,
          inReplyTo: msg.inReplyTo,
          references: msg.references,
        });
        const id = messageIds[sendIndex++]!;
        return { messageId: id, accepted: [msg.to.email], rejected: [] };
      }),
    } as any;

    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as any;
    const subject = buildTicketSubject('ACME-1001', 'Test 1', true);
    expect(buildTicketSubject('ACME-2001', 'Widget Issue', false)).toBe(
      'Re: [Ticket #ACME-2001] Widget Issue',
    );

    // Fire ack, reply (with CC), and resolved back-to-back without awaiting
    sendThreadedTicketMail({
      ticketId,
      prismaClient,
      mailService,
      logger,
      channel: 'EMAIL',
      message: {
        to: { email: 'alice@acme.test', name: 'Alice' },
        subject,
        text: 'Ack',
        html: '<p>Ack</p>',
        tag: 'ticket.created_ack',
      },
      errorLogMessage: 'ack failed',
    });

    sendThreadedTicketMail({
      ticketId,
      prismaClient,
      mailService,
      logger,
      channel: 'EMAIL',
      message: {
        to: { email: 'alice@acme.test', name: 'Alice' },
        cc: ['lead@acme.test'],
        subject,
        text: 'Check the trail mail and do the needful',
        html: '<p>Check the trail mail and do the needful</p>',
        tag: 'ticket.reply',
      },
      extraCustomFieldsOnPersist: { emailCc: ['lead@acme.test'] },
      errorLogMessage: 'reply failed',
    });

    sendThreadedTicketMail({
      ticketId,
      prismaClient,
      mailService,
      logger,
      channel: 'EMAIL',
      message: {
        to: { email: 'alice@acme.test', name: 'Alice' },
        cc: ['lead@acme.test'],
        subject,
        text: 'Ticket Resolved',
        html: '<p>Ticket Resolved</p>',
        tag: 'ticket.status_resolved',
      },
      errorLogMessage: 'resolved failed',
    });

    await flushMailQueue(60);

    expect(sentPayloads).toHaveLength(3);
    expect(sentPayloads.map((p) => p.tag)).toEqual([
      'ticket.created_ack',
      'ticket.reply',
      'ticket.status_resolved',
    ]);

    // Every email shares the exact same subject and builds an unbroken References chain
    expect(sentPayloads[0]).toMatchObject({
      subject: 'Re: Test 1',
      inReplyTo: '<cust-1@acme.test>',
      references: ['<cust-1@acme.test>'],
    });
    expect(sentPayloads[1]).toMatchObject({
      subject: 'Re: Test 1',
      inReplyTo: '<ack-1@desk.test>',
      references: ['<cust-1@acme.test>', '<ack-1@desk.test>'],
    });
    expect(sentPayloads[2]).toMatchObject({
      subject: 'Re: Test 1',
      inReplyTo: '<reply-1@desk.test>',
      references: ['<cust-1@acme.test>', '<ack-1@desk.test>', '<reply-1@desk.test>'],
    });

    // Preserves Acme organization, emailCc, and full references in DB
    const finalCustom = ticketStore[ticketId]!.customFields;
    expect(finalCustom.organization).toBe('Acme Corp');
    expect(finalCustom.emailCc).toEqual(['lead@acme.test']);
    expect(finalCustom.lastEmailMessageId).toBe('<resolved-1@desk.test>');
    expect(finalCustom.emailReferences).toEqual([
      '<cust-1@acme.test>',
      '<ack-1@desk.test>',
      '<reply-1@desk.test>',
      '<resolved-1@desk.test>',
    ]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('continues sending subsequent emails for the same ticket if one SMTP send fails', async () => {
    const ticketId = 'acme-ticket-1002';
    const ticketStore: Record<string, { customFields: Record<string, any> }> = {
      [ticketId]: {
        customFields: {
          organization: 'Acme Corp',
          emailMessageId: '<cust-2@acme.test>',
          emailReferences: ['<cust-2@acme.test>'],
        },
      },
    };

    const prismaClient = {
      ticket: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          const row = ticketStore[where.id];
          return row ? { customFields: structuredClone(row.customFields) } : null;
        }),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: { customFields: Record<string, any> } }) => {
          ticketStore[where.id] = { customFields: structuredClone(data.customFields) };
          return ticketStore[where.id];
        }),
      },
    };

    const mailService = {
      sendTicketMail: vi
        .fn()
        .mockRejectedValueOnce(new Error('Transient SMTP timeout'))
        .mockResolvedValueOnce({ messageId: '<resolved-2@desk.test>', accepted: ['bob@acme.test'], rejected: [] }),
    } as any;

    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as any;

    sendThreadedTicketMail({
      ticketId,
      prismaClient,
      mailService,
      logger,
      channel: 'EMAIL',
      message: {
        to: { email: 'bob@acme.test', name: 'Bob' },
        subject: 'Re: [Ticket #ACME-1002] Outage',
        text: 'Reply',
        html: '<p>Reply</p>',
        tag: 'ticket.reply',
      },
      errorLogMessage: 'reply failed',
    });

    sendThreadedTicketMail({
      ticketId,
      prismaClient,
      mailService,
      logger,
      channel: 'EMAIL',
      message: {
        to: { email: 'bob@acme.test', name: 'Bob' },
        subject: 'Re: [Ticket #ACME-1002] Outage',
        text: 'Resolved',
        html: '<p>Resolved</p>',
        tag: 'ticket.status_resolved',
      },
      errorLogMessage: 'resolved failed',
    });

    await flushMailQueue(40);

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(mailService.sendTicketMail).toHaveBeenCalledTimes(2);
    expect(extractEmailThreading(ticketStore[ticketId]!)).toEqual({
      inReplyTo: '<resolved-2@desk.test>',
      references: ['<cust-2@acme.test>', '<resolved-2@desk.test>'],
    });
  });
});
