import { Inject, Injectable } from '@nestjs/common';
import { type Prisma, RoleKey, type SupportTier, type TicketEventType } from '@abi-desk/db';
import { canEditTicket, canReadInternalNotes, resolveTicketScope } from '@abi-desk/rbac';
import { type Logger } from 'pino';
import { AuditService } from '../../common/audit/audit.service';
import { AppException } from '../../common/errors/app-exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { PINO_LOGGER } from '../../common/logging/logging.module';
import {
  type TenantTransaction,
  TenantPrismaService,
} from '../../infra/tenancy/tenant-prisma.service';
import { createHash, randomUUID } from 'node:crypto';
import { type AuthenticatedPrincipal } from '../auth/auth.types';
import { MediaService } from '../media/media.service';
import { MailService, isSystemRobotEmail, ABI_DESK_LOGO_BUFFER } from '../../infra/mail/mail.service';
import { type MailMessage } from '../../infra/mail/mail.types';
import {
  STICKMAN_RESOLVED_BUFFER,
  STICKMAN_CLOSED_BUFFER,
  STICKMAN_PENDING_BUFFER,
  STICKMAN_WALKING_BUFFER,
  STICKMAN_TOWARDS_BUFFER,
} from '../../infra/mail/stickman.assets';
import { escapeHtml, formatRichTextForEmail, renderTicketNotificationEmail } from '../../infra/mail/mail.templates';
import { StorageService } from '../../infra/storage/storage.service';
import { SlaService } from '../sla/sla.service';
import { SlaCalculator, type BusinessHoursDefinition } from '../sla/sla-calculator';
import {
  ACTIVE_STATUSES,
  type AddCommentDto,
  type CreateCategoryDto,
  type CreateOrganizationDto,
  type CreateTagDto,
  type CreateTicketDto,
  type ListCommentsDto,
  type ListTicketsDto,
  type MergeTicketsDto,
  type SplitTicketDto,
  type UnmergeTicketDto,
  type UpdateCategoryDto,
  type UpdateOrganizationDto,
  type UpdateTagDto,
  type UpdateTicketDto,
} from './ticket.dto';
import { ticketFilterFor, toPolicySubject } from './ticket-scope';

/** Ticket shape returned by list endpoints. Deliberately lean. */
const TICKET_LIST_SELECT = {
  id: true,
  number: true,
  subject: true,
  description: true,
  status: true,
  tier: true,
  priority: true,
  type: true,
  channel: true,
  category: true,
  subcategory: true,
  rootCause: true,
  capaNotes: true,
  brandId: true,
  queueId: true,
  teamId: true,
  team: { select: { id: true, name: true, tier: true } },
  createdAt: true,
  updatedAt: true,
  lastActivityAt: true,
  firstResponseAt: true,
  resolvedAt: true,
  closedAt: true,
  dueAt: true,
  escalationCount: true,
  reopenCount: true,
  publicCommentCount: true,
  internalNoteCount: true,
  attachmentCount: true,
  requesterId: true,
  requester: { select: { id: true, fullName: true, email: true } },
  assigneeId: true,
  assignee: { select: { id: true, fullName: true, email: true } },
  brand: { select: { id: true, name: true, slug: true, supportEmail: true } },
  tags: { select: { tag: { select: { name: true, slug: true, color: true } } } },
  comments: {
    select: {
      id: true,
      author: {
        select: {
          id: true,
          fullName: true,
          email: true,
          kind: true,
          roles: {
            include: {
              role: { select: { id: true, name: true, key: true, tier: true } },
            },
          },
        },
      },
    },
  },
  customFields: true,
} satisfies Prisma.TicketSelect;

/** Statuses that mean "no longer being worked". */
const TERMINAL_STATUSES = ['CLOSED', 'CANCELLED'] as const;

@Injectable()
export class TicketService {
  private readonly logger: Logger;

  constructor(
    private readonly prisma: TenantPrismaService,
    private readonly audit: AuditService,
    private readonly sla: SlaService,
    private readonly media: MediaService,
    private readonly mailService: MailService,
    private readonly storage: StorageService,
    @Inject(PINO_LOGGER) rootLogger: Logger,
  ) {
    this.logger = rootLogger.child({ context: 'TicketService' });
  }

  private gateway?: any;

  registerGateway(gateway: any) {
    this.gateway = gateway;
  }

  getGateway(): any {
    return this.gateway;
  }

  // =========================================================================
  // Create
  // =========================================================================

  /**
   * Creates a ticket.
   *
   * Everything happens in one transaction - the number allocation, the row, its first
   * timeline event, tag links and the outbox event. A ticket that exists without its
   * `CREATED` event, or whose number was allocated but never used, is a gap someone
   * has to explain later.
   */
  async create(principal: AuthenticatedPrincipal, dto: CreateTicketDto) {
    const tenantId = this.requireTenant(principal);

    // Raising on someone else's behalf is a staff action. Without this check any
    // customer could attribute a ticket to another user.
    if (dto.requesterId && dto.requesterId !== principal.userId) {
      if (principal.kind !== 'STAFF' && !principal.permissions.has('ticket:update:tenant')) {
        throw AppException.permissionDenied(
          'Raising a ticket on behalf of another user requires tenant-wide ticket rights.',
        );
      }
    }

    if (
      dto.requesterEmail &&
      dto.requesterEmail.toLowerCase().trim() !== principal.email?.toLowerCase().trim()
    ) {
      if (principal.kind !== 'STAFF' && !principal.permissions.has('ticket:update:tenant')) {
        throw AppException.permissionDenied(
          'Raising a ticket on behalf of another user requires tenant-wide ticket rights.',
        );
      }
    }

    const ticket = await this.prisma.run(async (tx) => {
      let requesterId = dto.requesterId;

      if (!requesterId && dto.requesterEmail) {
        const cleanEmail = dto.requesterEmail.trim().toLowerCase();
        let customerUser = await tx.user.findFirst({
          where: { tenantId, email: cleanEmail },
          select: { id: true, fullName: true, kind: true },
        });

        if (!customerUser) {
          const guestRole = await tx.role.findUnique({
            where: { key: 'GUEST_CUSTOMER' },
            select: { id: true },
          });

          const cleanName =
            dto.requesterName?.trim() || cleanEmail.split('@')[0] || 'Customer';

          customerUser = await tx.user.create({
            data: {
              tenantId,
              email: cleanEmail,
              fullName: cleanName,
              kind: 'CUSTOMER',
              status: 'ACTIVE',
              emailVerifiedAt: new Date(),
              isAvailable: false,
              ...(guestRole
                ? {
                  roles: {
                    create: { roleId: guestRole.id, tenantId },
                  },
                }
                : {}),
            },
            select: { id: true, fullName: true, kind: true },
          });
        } else if (
          dto.requesterName?.trim() &&
          customerUser.kind === 'CUSTOMER' &&
          customerUser.fullName !== dto.requesterName.trim()
        ) {
          await tx.user.update({
            where: { id: customerUser.id },
            data: { fullName: dto.requesterName.trim() },
          });
          customerUser.fullName = dto.requesterName.trim();
        }

        requesterId = customerUser.id;
      }

      if (!requesterId) {
        requesterId = principal.userId;
      }

      const brandId = await this.resolveBrandId(tx, tenantId, dto.brandId);

      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { ticketPrefix: true },
      });

      const sequence = await this.prisma.nextTicketSequence(tx, tenantId);
      const number = `${tenant.ticketPrefix}-${sequence}`;

      const requesterUser = await tx.user.findUnique({
        where: { id: requesterId },
        select: { email: true },
      });
      const autoMappings = await this.detectAutoDomainMappings(tx, tenantId, requesterUser?.email || '');
      const autoOrg =
        dto.organization || autoMappings.organization || this.detectOrganizationFromEmail(requesterUser?.email || '');
      const autoProd = dto.product || autoMappings.product || null;

      const mergedCustomFields: Record<string, any> = {
        ...(dto.customFields && typeof dto.customFields === 'object' ? dto.customFields : {}),
        ...(autoOrg ? { organization: autoOrg } : {}),
        ...(autoProd ? { product: autoProd } : {}),
      };

      const routing = await this.resolveQueueAndAutoAssign(
        tx,
        tenantId,
        brandId,
        dto.queueId,
        dto.assigneeId,
        autoProd,
      );

      const created = await tx.ticket.create({
        data: {
          tenantId,
          brandId,
          number,
          sequence,
          subject: dto.subject,
          description: dto.description,
          priority: dto.priority,
          type: dto.type,
          channel: dto.channel,
          category: dto.category ?? null,
          subcategory: dto.subcategory ?? null,
          requesterId,
          assigneeId: routing.assigneeId,
          queueId: routing.queueId,
          teamId: routing.teamId,
          status: routing.status,
          tier: routing.tier,
          lastActivityAt: new Date(),
          customFields: mergedCustomFields as Prisma.InputJsonValue,
        },
        select: { id: true, number: true, subject: true, status: true, priority: true },
      });

      await this.recordEvent(tx, {
        tenantId,
        ticketId: created.id,
        type: 'CREATED',
        actorId: principal.userId,
        toValue: created.number,
        metadata: {
          channel: dto.channel,
          priority: dto.priority,
          ...(autoOrg ? { organization: autoOrg } : {}),
          ...(autoProd ? { productName: autoProd } : {}),
          ...(routing.queueId ? { queueId: routing.queueId } : {}),
          ...(routing.routingStrategy ? { routingStrategy: routing.routingStrategy } : {}),
        },
      });

      if (routing.assigneeId) {
        await this.recordEvent(tx, {
          tenantId,
          ticketId: created.id,
          type: 'ASSIGNED',
          actorId: principal.userId,
          toValue: routing.assigneeId,
          metadata: {
            routingStrategy: routing.routingStrategy,
            queueId: routing.queueId,
            autoAssigned: true,
          },
        });
      }

      const tagIdsToAttach = [
        ...(dto.tags || []),
        ...autoMappings.matchingTags.map((t) => t.id),
      ];
      if (tagIdsToAttach.length > 0) {
        const uniqueTags = [...new Set(tagIdsToAttach)];
        await this.attachTags(tx, tenantId, created.id, uniqueTags, principal.userId);
      }

      if (dto.diagnostics && typeof dto.diagnostics === 'object') {
        const diag: any = dto.diagnostics;
        const pageUrl = diag.pageUrl || (typeof diag.page === 'string' ? diag.page : null);
        try {
          await tx.diagnosticBundle.create({
            data: {
              tenantId,
              ticketId: created.id,
              capturedAt: diag.capturedAt ? new Date(diag.capturedAt) : new Date(),
              pageUrl: pageUrl ? String(pageUrl).substring(0, 2048) : 'about:blank',
              pageTitle: diag.pageTitle ? String(diag.pageTitle).substring(0, 500) : null,
              userAgent: diag.userAgent ? String(diag.userAgent) : 'Widget Client',
              browserName: diag.browserName ? String(diag.browserName) : null,
              browserVersion: diag.browserVersion ? String(diag.browserVersion) : null,
              osName: diag.osName ? String(diag.osName) : null,
              osVersion: diag.osVersion ? String(diag.osVersion) : null,
              deviceType: diag.deviceType ? String(diag.deviceType) : null,
              screenWidth: diag.screenWidth ? Number(diag.screenWidth) : null,
              screenHeight: diag.screenHeight ? Number(diag.screenHeight) : null,
              viewportWidth: diag.viewportWidth ? Number(diag.viewportWidth) : null,
              viewportHeight: diag.viewportHeight ? Number(diag.viewportHeight) : null,
              devicePixelRatio: diag.devicePixelRatio ? Number(diag.devicePixelRatio) : null,
              timezone: diag.timezone ? String(diag.timezone) : null,
              locale: diag.locale ? String(diag.locale) : null,
              consoleEntries: Array.isArray(diag.consoleLogs) ? diag.consoleLogs : [],
              networkEntries: Array.isArray(diag.networkLogs) ? diag.networkLogs : [],
              jsErrors: Array.isArray(diag.errors) ? diag.errors : [],
            },
          });
        } catch (diagErr) {
          this.logger.warn({ err: diagErr, ticketId: created.id }, 'Could not attach initial diagnostics bundle');
        }
      }

      await this.applyAutoDomainTags(tx, tenantId, created.id, requesterId);
      await this.applyAutoCategoryKeywords(tx, tenantId, created.id, created.subject, dto.description, dto.customFields);

      const attachmentCount = await this.media.attachToTicket(
        tx,
        tenantId,
        created.id,
        dto.attachmentIds ?? [],
        principal.userId,
      );

      if (attachmentCount > 0) {
        await tx.ticket.update({
          where: { id: created.id },
          data: { attachmentCount: { increment: attachmentCount } },
        });
      }

      await this.sla.initializeClocksForTicket(tx, tenantId, {
        id: created.id,
        number: created.number,
        priority: created.priority,
        brandId,
        category: dto.category,
        channel: dto.channel,
        tier: 'L1',
        status: created.status,
      });

      await this.emit(tx, tenantId, 'ticket.created', created.id, {
        ticketId: created.id,
        number: created.number,
        priority: created.priority,
        requesterId,
        brandId,
      });

      return created;
    });

    await this.audit.record({
      action: 'ticket.created',
      resourceType: 'ticket',
      resourceId: ticket.id,
      resourceLabel: ticket.number,
      tenantId,
      actorId: principal.userId,
      actorEmail: principal.email,
    });

    this.logger.info({ ticketId: ticket.id, number: ticket.number, tenantId }, 'Ticket created');

    const result = await this.findByIdOrThrow(principal, ticket.id);

    if (this.gateway) {
      this.gateway.broadcastTicketCreated(tenantId, result);
    }

    // Automated acknowledgment email for Widget-created or staff-created customer tickets
    if ((result.channel === 'WIDGET' || dto.requesterEmail) && result.requester?.email) {
      const senderEmail = result.requester.email;
      const senderName = result.requester.fullName || senderEmail.split('@')[0] || 'Customer';
      const isWidget = result.channel === 'WIDGET';
      const trackMessage = isWidget
        ? 'You can track this ticket in the support widget or reply directly to this email at any time.'
        : 'You can reply directly to this email at any time to attach further details or follow up with our team.';

      const updateTimestamp =
        new Date().toLocaleString('en-US', {
          timeZone: 'Asia/Kolkata',
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        }) + ' IST';
      const updateToken = `${result.number}-received-${Date.now().toString(36)}`;

      const html = renderTicketNotificationEmail({
        title: 'Support Request Received',
        recipientName: senderName,
        message: `We have received your support request regarding <strong>"${escapeHtml(result.subject)}"</strong>. Our team is actively reviewing it and will respond as soon as possible.`,
        ticketNumber: result.number,
        ticketSubject: result.subject,
        statusLabel: 'Received',
        statusType: 'received',
        updateTimestamp,
        subFooterNote: trackMessage,
        updateToken,
      });

      sendThreadedTicketMail({
        ticketId: result.id,
        prismaClient: this.prisma.client,
        mailService: this.mailService,
        logger: this.logger,
        channel: isWidget ? 'WIDGET' : 'EMAIL',
        message: {
          to: { email: senderEmail, name: senderName },
          subject: buildTicketSubject(result.number, result.subject),
          text: `Hello ${senderName},\n\nWe have received your support request regarding "${result.subject}" (Ticket #${result.number}). Our team is actively reviewing it and will get back to you shortly.\n\n${trackMessage}\n\nBest regards,\nSupport Team`,
          html,
          tag: 'ticket.created_ack',
        },
        errorLogMessage: 'Failed to send ticket creation ack email',
      });
    }

    if (principal.userId) {
      await this.markAsReadQuietly(tenantId, principal.userId, result.id);
    }

    return result;
  }

  // =========================================================================
  // Read
  // =========================================================================

  /**
   * Fetches one ticket within the caller's scope.
   *
   * Returns 404 rather than 403 when the ticket exists but is out of scope. A 403
   * would confirm the ticket's existence, which for a customer probing sequential
   * ticket numbers is an information leak.
   */
  async findByIdOrThrow(principal: AuthenticatedPrincipal, id: string) {
    const scopeFilter = ticketFilterFor(principal);

    if (!scopeFilter) {
      throw AppException.notFound('Ticket', id);
    }

    const ticket = await this.prisma.client.ticket.findFirst({
      where: { id, deletedAt: null, ...scopeFilter },
      select: {
        ...TICKET_LIST_SELECT,
        description: true,
        subcategory: true,
        customFields: true,
        rootCause: true,
        capaNotes: true,
        rcaUpdatedAt: true,
        capaUpdatedAt: true,
        rcaUpdatedBy: { select: { id: true, fullName: true, email: true } },
        capaUpdatedBy: { select: { id: true, fullName: true, email: true } },
        confirmationRequestedAt: true,
        confirmedAt: true,
        lastCustomerReplyAt: true,
        lastAgentReplyAt: true,
        isSpam: true,
        sequence: true,
        brand: { select: { id: true, name: true, slug: true, supportEmail: true } },
        queue: { select: { id: true, name: true, slug: true, tier: true } },
        team: { select: { id: true, name: true, slug: true } },
        diagnosticBundle: {
          select: {
            id: true,
            capturedAt: true,
            pageUrl: true,
            pageTitle: true,
            referrerUrl: true,
            userAgent: true,
            browserName: true,
            browserVersion: true,
            osName: true,
            osVersion: true,
            deviceType: true,
            viewportWidth: true,
            viewportHeight: true,
            screenWidth: true,
            screenHeight: true,
            devicePixelRatio: true,
            timezone: true,
            locale: true,
            consoleErrorCount: true,
            consoleWarnCount: true,
            networkFailureCount: true,
            jsErrorCount: true,
          },
        },
        mediaAssets: {
          where: { commentId: null, chatMessageId: null },
          select: { id: true, originalFilename: true, mimeType: true },
        },
        linksTo: {
          select: {
            id: true,
            type: true,
            createdAt: true,
            source: {
              select: {
                id: true,
                number: true,
                subject: true,
                status: true,
                tier: true,
                priority: true,
                requester: { select: { id: true, fullName: true, email: true } },
              },
            },
          },
        },
        linksFrom: {
          select: {
            id: true,
            type: true,
            createdAt: true,
            target: {
              select: {
                id: true,
                number: true,
                subject: true,
                status: true,
                tier: true,
                priority: true,
                requester: { select: { id: true, fullName: true, email: true } },
              },
            },
          },
        },
        _count: { select: { mediaAssets: true, watchers: true, comments: true } },
      },
    });

    if (!ticket) {
      throw AppException.notFound('Ticket', id);
    }

    const customFields = (ticket.customFields as Record<string, any>) || {};
    const requesterEmail = ticket.requester?.email?.toLowerCase().trim();
    let rawCc: string[] = [];
    if (Array.isArray(customFields.emailCc)) {
      rawCc = customFields.emailCc;
    } else {
      const createdEvent = await this.prisma.client.ticketEvent.findFirst({
        where: { ticketId: id, type: 'CREATED' },
        select: { metadata: true },
      });
      const eventMeta = createdEvent?.metadata as Record<string, any> | null;
      rawCc = Array.isArray(eventMeta?.cc) ? eventMeta.cc : [];
    }
    const cleanCc = rawCc
      .filter((e): e is string => typeof e === 'string' && Boolean(e.trim()))
      .map((e) => e.trim())
      .filter((e) => e.toLowerCase() !== requesterEmail);

    let resolvedByName: string | null = null;
    if (ticket.status === 'RESOLVED' || ticket.status === 'CLOSED') {
      const resolvedEvent = await this.prisma.client.ticketEvent.findFirst({
        where: {
          ticketId: id,
          type: { in: ['RESOLVED', 'CLOSED', 'STATUS_CHANGED'] },
          OR:
            ticket.status === 'CLOSED' && !ticket.resolvedAt
              ? [{ type: 'CLOSED' }, { toValue: 'CLOSED' }]
              : [{ type: { in: ['RESOLVED', 'CLOSED'] } }, { toValue: { in: ['RESOLVED', 'CLOSED'] } }],
        },
        orderBy: { createdAt: 'desc' },
        select: { actorId: true, actorLabel: true },
      });
      if (resolvedEvent) {
        if (resolvedEvent.actorLabel) {
          resolvedByName = resolvedEvent.actorLabel;
        } else if (resolvedEvent.actorId) {
          const actor = await this.prisma.client.user.findUnique({
            where: { id: resolvedEvent.actorId },
            select: { fullName: true },
          });
          resolvedByName = actor?.fullName ?? null;
        }
      }
    }

    return {
      ...ticket,
      cc: cleanCc,
      resolvedByName,
    };
  }

  private async attachCreationCc(tickets: any[]) {
    if (!tickets || tickets.length === 0) return tickets;
    const ticketIds = tickets.map((t) => t.id);
    const createdEvents = await this.prisma.client.ticketEvent.findMany({
      where: { ticketId: { in: ticketIds }, type: 'CREATED' },
      select: { ticketId: true, metadata: true },
    });
    const ccByTicketId = new Map<string, string[]>();
    for (const ev of createdEvents) {
      const meta = ev.metadata as any;
      if (Array.isArray(meta?.cc) && meta.cc.length > 0) {
        ccByTicketId.set(ev.ticketId, meta.cc);
      }
    }
    return tickets.map((t) => {
      const custom = (t.customFields as Record<string, any>) || {};
      const rawCc = Array.isArray(custom.emailCc) ? custom.emailCc : ccByTicketId.get(t.id) || [];
      const requesterEmail = t.requester?.email?.toLowerCase().trim();
      const cleanCc = rawCc
        .filter((e: any): e is string => typeof e === 'string' && Boolean(e.trim()))
        .map((e: string) => e.trim())
        .filter((e: string) => e.toLowerCase() !== requesterEmail);
      return {
        ...t,
        cc: cleanCc,
      };
    });
  }

  /**
   * Computes business-hours active First Response Time (mins) and Resolution Time (hours)
   * per ticket, deducting paused statuses (On Hold, Pending Customer, Awaiting Confirmation)
   * and Resolved/Closed -> Reopened durations.
   */
  private async attachTimeMetrics(tickets: any[]) {
    if (!tickets || tickets.length === 0) return tickets;

    const targetTicketIds = tickets
      .filter(
        (t) =>
          t.firstResponseAt ||
          t.resolvedAt ||
          (t.status !== 'CANCELLED' && t.closedAt) ||
          t.status === 'RESOLVED' ||
          t.status === 'CLOSED',
      )
      .map((t) => t.id);

    if (targetTicketIds.length === 0) {
      return tickets.map((t) => ({
        ...t,
        firstResponseTimeMinutes: null,
        firstResponseTimeSeconds: null,
        resolutionTimeHours: null,
        resolutionTimeSeconds: null,
        resolvedByName: null,
      }));
    }

    const [bhRecord, statusEvents] = await Promise.all([
      this.prisma.client.businessHours
        .findFirst({
          where: { isDefault: true },
          include: { days: true, holidays: true },
        })
        .then(
          (res) =>
            res ??
            this.prisma.client.businessHours.findFirst({
              include: { days: true, holidays: true },
            }),
        ),
      this.prisma.client.ticketEvent.findMany({
        where: {
          ticketId: { in: targetTicketIds },
          type: {
            in: [
              'STATUS_CHANGED',
              'RESOLVED',
              'CLOSED',
              'REOPENED',
              'CANCELLED',
              'ESCALATED',
              'TIER_CHANGED',
            ],
          },
        },
        orderBy: { createdAt: 'asc' },
        select: {
          ticketId: true,
          type: true,
          fromValue: true,
          toValue: true,
          createdAt: true,
          actorId: true,
          actorLabel: true,
        },
      }),
    ]);

    const businessHours: BusinessHoursDefinition | null = bhRecord
      ? {
          timezone: bhRecord.timezone,
          isAlwaysOpen: bhRecord.isAlwaysOpen,
          days: bhRecord.days.map((d) => ({
            weekday: d.weekday,
            startMinute: d.startMinute,
            endMinute: d.endMinute,
          })),
          holidays: bhRecord.holidays.map((h) => ({
            date: h.date,
            recursAnnually: h.recursAnnually,
          })),
        }
      : null;

    const eventsByTicketId = new Map<
      string,
      Array<{ fromValue?: string | null; toValue?: string | null; createdAt: Date; actorId?: string | null; actorLabel?: string | null }>
    >();
    for (const ev of statusEvents) {
      const list = eventsByTicketId.get(ev.ticketId) ?? [];
      const fallbackToValue =
        ev.type === 'RESOLVED' || ev.type === 'CLOSED' || ev.type === 'REOPENED' || ev.type === 'CANCELLED'
          ? ev.type
          : null;
      list.push({
        fromValue: ev.fromValue,
        toValue: ev.toValue || fallbackToValue,
        createdAt: ev.createdAt,
        actorId: ev.actorId,
        actorLabel: ev.actorLabel,
      });
      eventsByTicketId.set(ev.ticketId, list);
    }

    // Batch-resolve actor names for resolved/closed tickets
    const actorIdsToLookup = new Set<string>();
    const resolvedEventByTicketId = new Map<string, { actorId?: string | null; actorLabel?: string | null }>();
    for (const t of tickets) {
      if (t.status !== 'RESOLVED' && t.status !== 'CLOSED') continue;
      const evs = eventsByTicketId.get(t.id) ?? [];
      const matching = [...evs]
        .reverse()
        .find((e) => (t.status === 'CLOSED' && !t.resolvedAt ? e.toValue === 'CLOSED' : e.toValue === 'RESOLVED' || e.toValue === 'CLOSED'));
      if (matching) {
        resolvedEventByTicketId.set(t.id, matching);
        if (!matching.actorLabel && matching.actorId) {
          actorIdsToLookup.add(matching.actorId);
        }
      }
    }

    const actorNameById = new Map<string, string>();
    if (actorIdsToLookup.size > 0) {
      const actors = await this.prisma.client.user.findMany({
        where: { id: { in: Array.from(actorIdsToLookup) } },
        select: { id: true, fullName: true },
      });
      for (const a of actors) {
        if (a.fullName) actorNameById.set(a.id, a.fullName);
      }
    }

    return tickets.map((t) => {
      const events = eventsByTicketId.get(t.id) ?? [];
      const createdAt = new Date(t.createdAt);

      const resolvedEv = resolvedEventByTicketId.get(t.id);
      const resolvedByName = resolvedEv
        ? resolvedEv.actorLabel || (resolvedEv.actorId ? actorNameById.get(resolvedEv.actorId) ?? null : null)
        : null;

      const firstResponseActiveMins = t.firstResponseAt
        ? SlaCalculator.calculateActiveBusinessMinutes({
            createdAt,
            endAt: new Date(t.firstResponseAt),
            statusEvents: events,
            businessHours,
          })
        : null;

      const firstResponseTimeMinutes =
        firstResponseActiveMins !== null ? Math.round(firstResponseActiveMins) : null;
      const firstResponseTimeSeconds =
        firstResponseActiveMins !== null ? Math.round(firstResponseActiveMins * 60) : null;

      const resolutionEnd = t.resolvedAt
        ? new Date(t.resolvedAt)
        : t.status !== 'CANCELLED' && t.closedAt
          ? new Date(t.closedAt)
          : null;

      const resolutionActiveMins = resolutionEnd
        ? SlaCalculator.calculateActiveBusinessMinutes({
            createdAt,
            endAt: resolutionEnd,
            statusEvents: events,
            businessHours,
          })
        : null;

      const resolutionTimeHours =
        resolutionActiveMins !== null
          ? Math.round((resolutionActiveMins / 60) * 100) / 100
          : null;
      const resolutionTimeSeconds =
        resolutionActiveMins !== null ? Math.round(resolutionActiveMins * 60) : null;

      return {
        ...t,
        firstResponseTimeMinutes,
        firstResponseTimeSeconds,
        resolutionTimeHours,
        resolutionTimeSeconds,
        resolvedByName,
      };
    });
  }

  /**
   * Marks a ticket as read for the signed-in user (persisted per user in DB).
   */
  async markAsRead(principal: AuthenticatedPrincipal, ticketId: string): Promise<void> {
    await this.ensureTicketExistsAndScoped(principal, ticketId);
    const tenantId = principal.tenantId;
    if (!tenantId) return;
    await this.markAsReadQuietly(tenantId, principal.userId, ticketId);
  }

  /**
   * Marks all tickets as read for the signed-in user by advancing their
   * `ticketsReadWatermark` and updating existing `ticket_read_state` cursors.
   */
  async markAllAsRead(principal: AuthenticatedPrincipal): Promise<void> {
    if (!principal.userId) return;
    const now = new Date();
    const nowIso = now.toISOString();

    const userRecord = await this.prisma.client.user.findUnique({
      where: { id: principal.userId },
      select: { externalMetadata: true },
    });
    const metadata =
      userRecord?.externalMetadata &&
      typeof userRecord.externalMetadata === 'object' &&
      !Array.isArray(userRecord.externalMetadata)
        ? (userRecord.externalMetadata as Record<string, any>)
        : {};

    await Promise.all([
      this.prisma.client.user.update({
        where: { id: principal.userId },
        data: { externalMetadata: { ...metadata, ticketsReadWatermark: nowIso } },
      }),
      this.prisma.client.ticketReadState.updateMany({
        where: { userId: principal.userId },
        data: { lastReadAt: now },
      }),
    ]);
  }

  /**
   * Marks only the specified (scoped) ticket IDs as read for the signed-in user.
   */
  async markBatchAsRead(principal: AuthenticatedPrincipal, ticketIds: string[]): Promise<void> {
    if (!principal.userId || !principal.tenantId || !ticketIds?.length) return;
    const scopeFilter = ticketFilterFor(principal);
    if (!scopeFilter) return;

    const cleanIds = Array.from(new Set(ticketIds.filter((id) => typeof id === 'string' && id.trim())));
    if (cleanIds.length === 0) return;

    const scopedTickets = await this.prisma.client.ticket.findMany({
      where: { id: { in: cleanIds }, deletedAt: null, ...scopeFilter },
      select: { id: true },
    });
    if (scopedTickets.length === 0) return;

    const tenantId = principal.tenantId;
    const now = new Date();
    await Promise.all(
      scopedTickets.map((t) =>
        this.prisma.client.ticketReadState.upsert({
          where: { userId_ticketId: { userId: principal.userId, ticketId: t.id } },
          create: { tenantId, userId: principal.userId, ticketId: t.id, lastReadAt: now },
          update: { lastReadAt: now },
        }),
      ),
    );
  }

  private async markAsReadQuietly(
    tenantId: string,
    userId: string,
    ticketId: string,
  ): Promise<void> {
    try {
      const now = new Date();
      await this.prisma.client.ticketReadState.upsert({
        where: { userId_ticketId: { userId, ticketId } },
        create: { tenantId, userId, ticketId, lastReadAt: now },
        update: { lastReadAt: now },
      });
    } catch {
      // Never block ticket operations if read-cursor update fails
    }
  }

  /**
   * Computes per-user `isUnread` from `ticket_read_state` + user's baseline
   * `ticketsReadWatermark` so historical tickets aren't flooded as unread on rollout.
   */
  private async attachReadState(principal: AuthenticatedPrincipal, tickets: any[]) {
    if (!tickets || tickets.length === 0 || !principal.userId) return tickets;

    try {
      const ticketIds = tickets.map((t) => t.id);
      const [userRecord, readStates] = await Promise.all([
        this.prisma.client.user.findUnique({
          where: { id: principal.userId },
          select: { externalMetadata: true },
        }),
        this.prisma.client.ticketReadState.findMany({
          where: { userId: principal.userId, ticketId: { in: ticketIds } },
          select: { ticketId: true, lastReadAt: true },
        }),
      ]);

      const metadata =
        userRecord?.externalMetadata &&
        typeof userRecord.externalMetadata === 'object' &&
        !Array.isArray(userRecord.externalMetadata)
          ? (userRecord.externalMetadata as Record<string, any>)
          : {};

      let watermarkMs: number;
      if (typeof metadata.ticketsReadWatermark === 'string') {
        const parsed = Date.parse(metadata.ticketsReadWatermark);
        watermarkMs = Number.isNaN(parsed) ? Date.now() : parsed;
      } else {
        const nowIso = new Date().toISOString();
        watermarkMs = Date.parse(nowIso);
        await this.prisma.client.user
          .update({
            where: { id: principal.userId },
            data: { externalMetadata: { ...metadata, ticketsReadWatermark: nowIso } },
          })
          .catch(() => {});
      }

      const readMap = new Map<string, number>();
      for (const rs of readStates) {
        readMap.set(rs.ticketId, rs.lastReadAt.getTime());
      }

      return tickets.map((t) => {
        const activityMs = new Date(t.lastActivityAt || t.createdAt).getTime();
        const lastReadMs = readMap.get(t.id);
        const isUnread = lastReadMs !== undefined ? activityMs > lastReadMs : activityMs > watermarkMs;
        return {
          ...t,
          isUnread,
        };
      });
    } catch {
      return tickets;
    }
  }

  /**
   * Fast existence and permission check without joining heavy relations or diagnostic payloads.
   */
  async ensureTicketExistsAndScoped(principal: AuthenticatedPrincipal, ticketId: string) {
    const scopeFilter = ticketFilterFor(principal);
    if (!scopeFilter) {
      throw AppException.notFound('Ticket', ticketId);
    }

    const ticket = await this.prisma.client.ticket.findFirst({
      where: { id: ticketId, deletedAt: null, ...scopeFilter },
      select: { id: true },
    });

    if (!ticket) {
      throw AppException.notFound('Ticket', ticketId);
    }
  }

  /**
   * Lists tickets within the caller's scope.
   *
   * When `q` is present the query runs through PostgreSQL full text: the ranked ids
   * come from a raw query against the maintained `searchVector`, then the rows are
   * fetched through Prisma so the shape and the scope filter stay in one place. Doing
   * the whole thing in raw SQL would duplicate the scope logic, which is the last
   * thing that should exist twice.
   */
  async list(principal: AuthenticatedPrincipal, query: ListTicketsDto) {
    const scopeFilter = ticketFilterFor(principal);

    if (!scopeFilter) {
      return { tickets: [], total: 0, page: query.page, pageSize: query.pageSize, pages: 0 };
    }

    const where = this.buildWhere(principal, query, scopeFilter);

    if (query.q) {
      return this.searchList(principal, query, where);
    }

    const orderBy = this.buildOrderBy(query);
    const skip = (query.page - 1) * query.pageSize;

    const [tickets, total] = await Promise.all([
      this.prisma.client.ticket.findMany({
        where,
        select: TICKET_LIST_SELECT,
        orderBy,
        skip,
        take: query.pageSize,
      }),
      this.prisma.client.ticket.count({ where }),
    ]);

    const ticketsWithCc = await this.attachCreationCc(tickets);
    const enrichedTickets = await this.attachTimeMetrics(ticketsWithCc);
    const withReadState = await this.attachReadState(principal, enrichedTickets);

    return {
      tickets: withReadState,
      total,
      page: query.page,
      pageSize: query.pageSize,
      pages: Math.ceil(total / query.pageSize),
    };
  }

  /**
   * The activity timeline.
   *
   * Append-only in the database (a trigger refuses UPDATE), so this is the record of
   * what actually happened to a ticket rather than a reconstruction.
   */
  async timeline(principal: AuthenticatedPrincipal, ticketId: string) {
    // Establishes scope: throws 404 if the caller cannot see the ticket at all.
    await this.ensureTicketExistsAndScoped(principal, ticketId);

    const events = await this.prisma.client.ticketEvent.findMany({
      where: { ticketId },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        type: true,
        actorId: true,
        actorType: true,
        actorLabel: true,
        fromValue: true,
        toValue: true,
        metadata: true,
        createdAt: true,
      },
    });

    // Internal-only events must not leak to a customer through the timeline, which
    // would defeat the point of internal notes being restricted.
    const mayReadInternal = canReadInternalNotes(toPolicySubject(principal));

    let filteredEvents = events;
    if (!mayReadInternal) {
      const internalOnly = new Set<TicketEventType>(['INTERNAL_NOTE_ADDED']);
      filteredEvents = events.filter((event) => !internalOnly.has(event.type));
    }

    // Resolve comment details and actor details to enrich the timeline for the client
    const commentIds: string[] = [];
    const userIds = new Set<string>();

    for (const event of filteredEvents) {
      if (event.actorId && event.actorType === 'USER') {
        userIds.add(event.actorId);
      }
      if (
        (event.type === 'COMMENT_ADDED' || event.type === 'INTERNAL_NOTE_ADDED') &&
        event.metadata &&
        typeof event.metadata === 'object' &&
        !Array.isArray(event.metadata)
      ) {
        const metadataObj = event.metadata as Record<string, any>;
        if (metadataObj.commentId && typeof metadataObj.commentId === 'string') {
          commentIds.push(metadataObj.commentId);
        }
      }
    }

    const [comments, users] = await Promise.all([
      commentIds.length > 0
        ? this.prisma.client.ticketComment.findMany({
          where: { id: { in: commentIds } },
          include: {
            author: { select: { id: true, fullName: true, email: true, kind: true } },
            mediaAssets: {
              select: { id: true, originalFilename: true, mimeType: true },
            },
          },
        })
        : [],
      userIds.size > 0
        ? this.prisma.client.user.findMany({
          where: { id: { in: Array.from(userIds) } },
          select: {
            id: true,
            fullName: true,
            displayName: true,
            email: true,
            kind: true,
            avatarUrl: true,
            jobTitle: true,
            roles: {
              include: {
                role: { select: { id: true, name: true, key: true } },
              },
            },
          },
        })
        : [],
    ]);

    const commentMap = new Map(comments.map((c) => [c.id, c]));
    const userMap = new Map(users.map((u) => [u.id, u]));

    const enrichedEvents = filteredEvents.map((event) => {
      const enrichedEvent: any = { ...event };
      enrichedEvent.rawType = event.type;
      enrichedEvent.eventType = event.type;

      // Attach actor details if resolved
      if (event.actorId && event.actorType === 'USER') {
        const user = userMap.get(event.actorId);
        if (user) {
          const roleName =
            (user as any).roles?.[0]?.role?.name ||
            (user.kind === 'STAFF' ? 'Support Agent' : 'Customer');
          enrichedEvent.actor = {
            id: user.id,
            fullName: user.fullName,
            displayName: (user as any).displayName || user.fullName,
            email: user.email,
            kind: user.kind,
            avatarUrl: (user as any).avatarUrl,
            jobTitle: (user as any).jobTitle,
            roleName,
            role: roleName,
          };
        }
      }

      // If it's a comment event, attach its body and map its type to 'COMMENT' for widget rendering
      if (
        (event.type === 'COMMENT_ADDED' || event.type === 'INTERNAL_NOTE_ADDED') &&
        event.metadata &&
        typeof event.metadata === 'object' &&
        !Array.isArray(event.metadata)
      ) {
        const metadataObj = event.metadata as Record<string, any>;
        const commentId = metadataObj.commentId;
        if (commentId) {
          const comment = commentMap.get(commentId);
          if (comment) {
            enrichedEvent.body = comment.body;
            enrichedEvent.bodyFormat = comment.bodyFormat;
            enrichedEvent.type = 'COMMENT'; // Map to COMMENT so widget-ui renders it correctly
            if (comment.author) {
              const authorUser = userMap.get(comment.author.id);
              const roleName =
                (authorUser as any)?.roles?.[0]?.role?.name ||
                (comment.author.kind === 'STAFF' ? 'Support Agent' : 'Customer');
              enrichedEvent.actor = {
                id: comment.author.id,
                fullName: comment.author.fullName,
                displayName: (authorUser as any)?.displayName || comment.author.fullName,
                email: comment.author.email,
                kind: comment.author.kind,
                avatarUrl: (authorUser as any)?.avatarUrl,
                jobTitle: (authorUser as any)?.jobTitle,
                roleName,
                role: roleName,
              };
            }
            if (comment.visibility) {
              enrichedEvent.visibility = comment.visibility;
            }
            if (comment.mediaAssets) {
              enrichedEvent.attachments = comment.mediaAssets.map((att: any) => ({
                id: att.id,
                originalFilename: att.originalFilename,
                mimeType: att.mimeType,
              }));
            }
          }
        }
      }

      return enrichedEvent;
    });

    const finalEvents = enrichedEvents.filter((event) => {
      if (!mayReadInternal && event.visibility === 'INTERNAL') {
        return false;
      }
      return true;
    });

    return { events: finalEvents };
  }

  // =========================================================================
  // Update
  // =========================================================================

  /**
   * Updates ticket fields.
   *
   * `ticket:update:own` is limited to tickets the caller reported;
   * `ticket:update:tenant` is unrestricted within the tenant. Status is deliberately
   * not settable here - status moves go through the workflow engine, which validates
   * the transition and its permission.
   */
  async update(principal: AuthenticatedPrincipal, id: string, dto: UpdateTicketDto) {
    const tenantId = this.requireTenant(principal);
    const existing = await this.findByIdOrThrow(principal, id);

    const editable = canEditTicket(toPolicySubject(principal), {
      requesterId: existing.requester.id,
      tenantId,
    });

    if (!editable) {
      throw AppException.permissionDenied('You may only edit tickets you reported.', {
        ticketId: id,
        requesterId: existing.requester.id,
      });
    }

    if (TERMINAL_STATUSES.includes(existing.status as (typeof TERMINAL_STATUSES)[number])) {
      throw AppException.conflict(
        `Ticket ${existing.number} is ${existing.status.toLowerCase()} and cannot be edited.`,
        { ticketId: id, status: existing.status },
      );
    }

    if (dto.priority !== undefined && dto.priority !== existing.priority) {
      const isAuthorizedForPriority =
        principal.roles.includes('L1_SUPPORT') ||
        principal.roles.includes('L2_SUPPORT') ||
        principal.roles.includes('L3_SUPPORT') ||
        principal.roles.includes('DEV_TEAM') ||
        principal.roles.includes('DEVOPS_TEAM') ||
        principal.roles.includes('TENANT_ADMIN') ||
        principal.roles.includes('PLATFORM_ADMIN');

      if (!isAuthorizedForPriority) {
        throw AppException.permissionDenied(
          'Only authorized support, engineering, DevOps, and admin roles may adjust ticket priority.',
          { ticketId: id, currentPriority: existing.priority, requestedPriority: dto.priority, roles: principal.roles },
        );
      }
    }

    const nextProdCheck =
      dto.product !== undefined
        ? dto.product
        : (dto.customFields as any)?.product !== undefined
          ? (dto.customFields as any).product
          : undefined;

    const isTenantAdmin = principal.roles.includes('TENANT_ADMIN') || principal.isPlatformAdmin;
    if (!isTenantAdmin && nextProdCheck !== undefined && nextProdCheck !== null && nextProdCheck !== '') {
      const allowedProds = (principal.productNames || []).map((p) => p.toLowerCase());
      if (allowedProds.length > 0 && !allowedProds.includes(nextProdCheck.toLowerCase())) {
        throw AppException.permissionDenied(
          `You cannot reassign this ticket to "${nextProdCheck}". You are only authorized for: ${(principal.productNames || []).join(', ')}.`,
          { requestedProduct: nextProdCheck, allowedProducts: principal.productNames },
        );
      }
    }

    const updated = await this.prisma.run(async (tx) => {
      const existingCustom =
        existing.customFields && typeof existing.customFields === 'object'
          ? (existing.customFields as Record<string, any>)
          : {};

      const nextOrg =
        dto.organization !== undefined
          ? dto.organization
          : (dto.customFields as any)?.organization !== undefined
            ? (dto.customFields as any).organization
            : undefined;

      const nextProd =
        dto.product !== undefined
          ? dto.product
          : (dto.customFields as any)?.product !== undefined
            ? (dto.customFields as any).product
            : undefined;

      let mergedCustomFields: Record<string, any> | undefined = undefined;
      if (dto.customFields || nextOrg !== undefined || nextProd !== undefined) {
        mergedCustomFields = {
          ...existingCustom,
          ...(dto.customFields && typeof dto.customFields === 'object' ? dto.customFields : {}),
        };
        if (nextOrg !== undefined) {
          if (nextOrg === null || nextOrg === '') {
            delete mergedCustomFields.organization;
          } else {
            mergedCustomFields.organization = nextOrg;
          }
        }
        if (nextProd !== undefined) {
          if (nextProd === null || nextProd === '') {
            delete mergedCustomFields.product;
          } else {
            mergedCustomFields.product = nextProd;
          }
        }
      }

      const result = await tx.ticket.update({
        where: { id },
        data: {
          ...(dto.subject !== undefined ? { subject: dto.subject } : {}),
          ...(dto.description !== undefined ? { description: dto.description } : {}),
          ...(dto.priority !== undefined ? { priority: dto.priority } : {}),
          ...(dto.type !== undefined ? { type: dto.type } : {}),
          ...(dto.category !== undefined ? { category: dto.category } : {}),
          ...(dto.subcategory !== undefined ? { subcategory: dto.subcategory } : {}),
          ...(dto.rootCause !== undefined
            ? {
              rootCause: dto.rootCause,
              rcaUpdatedAt: new Date(),
              rcaUpdatedById: principal.userId,
            }
            : {}),
          ...(dto.capaNotes !== undefined
            ? {
              capaNotes: dto.capaNotes,
              capaUpdatedAt: new Date(),
              capaUpdatedById: principal.userId,
            }
            : {}),
          ...(mergedCustomFields !== undefined
            ? { customFields: mergedCustomFields as Prisma.InputJsonValue }
            : {}),
          lastActivityAt: new Date(),
        },
        select: {
          id: true,
          number: true,
          subject: true,
          priority: true,
          type: true,
          category: true,
          subcategory: true,
          rootCause: true,
          capaNotes: true,
          rcaUpdatedAt: true,
          capaUpdatedAt: true,
        },
      });

      // Priority changes drive SLA targets and escalation, so they belong on the
      // timeline rather than only in the audit log.
      if (dto.priority !== undefined && dto.priority !== existing.priority) {
        await this.recordEvent(tx, {
          tenantId,
          ticketId: id,
          type: 'PRIORITY_CHANGED',
          actorId: principal.userId,
          fromValue: existing.priority,
          toValue: dto.priority,
        });
      }

      if (dto.category !== undefined && dto.category !== existing.category) {
        await this.recordEvent(tx, {
          tenantId,
          ticketId: id,
          type: 'CATEGORY_CHANGED',
          actorId: principal.userId,
          fromValue: existing.category ?? null,
          toValue: dto.category ?? null,
        });
      }

      if (nextOrg !== undefined && nextOrg !== (existingCustom.organization || null)) {
        await this.recordEvent(tx, {
          tenantId,
          ticketId: id,
          type: 'CATEGORY_CHANGED',
          actorId: principal.userId,
          fromValue: existingCustom.organization || '-None-',
          toValue: nextOrg || '-None-',
          metadata: { field: 'organization', label: 'Organization / Account' },
        });
      }

      if (nextProd !== undefined && nextProd !== (existingCustom.product || null)) {
        await this.recordEvent(tx, {
          tenantId,
          ticketId: id,
          type: 'CATEGORY_CHANGED',
          actorId: principal.userId,
          fromValue: existingCustom.product || '-None-',
          toValue: nextProd || '-None-',
          metadata: { field: 'product', label: 'Product Name' },
        });
      }

      await this.emit(tx, tenantId, 'ticket.updated', id, {
        ticketId: id,
        changed: Object.keys(dto),
      });

      return result;
    });

    await this.audit.record({
      action: 'ticket.updated',
      resourceType: 'ticket',
      resourceId: id,
      resourceLabel: updated.number,
      tenantId,
      actorId: principal.userId,
      actorEmail: principal.email,
      changes: this.audit.diff(
        existing as unknown as Record<string, unknown>,
        updated as unknown as Record<string, unknown>,
        ['subject', 'priority', 'type', 'category', 'subcategory'],
      ),
    });

    const result = await this.findByIdOrThrow(principal, id);

    if (this.gateway) {
      this.gateway.broadcastTicketUpdated(tenantId, id, result);
    }

    return result;
  }

  // =========================================================================
  // Comments and internal notes
  // =========================================================================

  /**
   * Adds a reply or an internal note.
   *
   * One table with a visibility discriminator, so the timeline is a single ordered
   * read. The permission check is the load-bearing part: `INTERNAL` requires
   * `ticket:note:internal`, which the requirements grant to L1-Dev and withhold from
   * Guest *and* Tenant Admin.
   */
  async addComment(principal: AuthenticatedPrincipal, ticketId: string, dto: AddCommentDto) {
    const tenantId = this.requireTenant(principal);
    const ticket = await this.findByIdOrThrow(principal, ticketId);

    const canWriteNote =
      principal.permissions.has('ticket:note:internal') ||
      principal.roles.some((r) =>
        ['TENANT_ADMIN', 'ADMIN', 'PLATFORM_ADMIN', 'SUPER_ADMIN'].includes(r),
      ) ||
      principal.isPlatformAdmin;

    if (dto.visibility === 'INTERNAL' && !canWriteNote) {
      throw AppException.permissionDenied(
        'Internal notes require the ticket:note:internal permission.',
        { ticketId, roles: principal.roles },
      );
    }

    // A customer replying must actually be a participant, not any authenticated user
    // who can see the ticket.
    const isRequester = ticket.requester.id === principal.userId;
    const isStaff = principal.kind === 'STAFF';

    if (!isStaff && !isRequester) {
      throw AppException.permissionDenied('You may only comment on your own tickets.');
    }

    let pendingReplyMail: Parameters<typeof sendThreadedTicketMail>[0] | null = null;

    const comment = await this.prisma.run(async (tx) => {
      const cleanedBody = cleanClipboardFragments(dto.body);
      const created = await tx.ticketComment.create({
        data: {
          tenantId,
          ticketId,
          authorId: principal.userId,
          visibility: dto.visibility,
          body: cleanedBody,
          bodyFormat: dto.bodyFormat,
        },
        select: {
          id: true,
          body: true,
          visibility: true,
          bodyFormat: true,
          createdAt: true,
          author: { select: { id: true, fullName: true, email: true, kind: true } },
        },
      });

      if (dto.attachments && dto.attachments.length > 0) {
        await tx.mediaAsset.updateMany({
          where: {
            id: { in: dto.attachments },
            tenantId,
          },
          data: {
            commentId: created.id,
            ticketId,
          },
        });
        const linkedAssets = await tx.mediaAsset.findMany({
          where: { commentId: created.id },
          select: { id: true, originalFilename: true, mimeType: true },
        });
        (created as any).mediaAssets = linkedAssets;
      } else {
        (created as any).mediaAssets = [];
      }

      const isPublic = dto.visibility === 'PUBLIC';

      // First response is a headline SLA metric, and it means the first *public*
      // reply from staff. An internal note is not an answer to the customer.
      const isFirstStaffReply = isPublic && isStaff && ticket.firstResponseAt === null;

      // When staff begins actively working on a ticket (internal note or staff reply)
      // that is currently in NEW, OPEN, or TRIAGE, move status to IN_PROGRESS.
      const shouldMoveToInProgress =
        isStaff &&
        (ticket.status === 'NEW' || ticket.status === 'OPEN' || ticket.status === 'TRIAGE');

      await tx.ticket.update({
        where: { id: ticketId },
        data: {
          lastActivityAt: new Date(),
          ...(shouldMoveToInProgress ? { status: 'IN_PROGRESS' } : {}),
          ...(isPublic
            ? { publicCommentCount: { increment: 1 } }
            : { internalNoteCount: { increment: 1 } }),
          ...(isFirstStaffReply ? { firstResponseAt: new Date() } : {}),
          ...(isPublic && isStaff ? { lastAgentReplyAt: new Date() } : {}),
          ...(isPublic && !isStaff ? { lastCustomerReplyAt: new Date() } : {}),
        },
      });

      if (isFirstStaffReply) {
        await this.sla.recordFirstResponse(tx, tenantId, ticketId, new Date());
      }

      if (shouldMoveToInProgress) {
        await this.recordEvent(tx, {
          tenantId,
          ticketId,
          type: 'STATUS_CHANGED',
          actorId: principal.userId,
          fromValue: ticket.status,
          toValue: 'IN_PROGRESS',
          metadata: {
            reason: isPublic ? 'Public staff reply added' : 'Internal note added',
          },
        });

        await this.emit(tx, tenantId, 'ticket.status_changed', ticketId, {
          ticketId,
          fromStatus: ticket.status,
          toStatus: 'IN_PROGRESS',
          actorId: principal.userId,
        });
      }

      const requesterEmail = ticket.requester?.email?.toLowerCase().trim();
      const supportEmails = getKnownSupportEmails(ticket.brand?.supportEmail);

      const rawDtoCc = Array.isArray(dto.cc) ? dto.cc : [];
      const sanitizedCc = rawDtoCc
        .filter((e): e is string => typeof e === 'string' && Boolean(e.trim()))
        .map((e) => e.trim())
        .filter((e) => {
          const lower = e.toLowerCase();
          return lower !== requesterEmail && !supportEmails.has(lower) && !isSystemRobotEmail(lower);
        });

      if (dto.cc !== undefined) {
        const currentCustom = (ticket.customFields as Record<string, any>) || {};
        await tx.ticket.update({
          where: { id: ticketId },
          data: {
            customFields: {
              ...currentCustom,
              emailCc: sanitizedCc,
            },
          },
        });
      }

      await this.recordEvent(tx, {
        tenantId,
        ticketId,
        type: isPublic ? 'COMMENT_ADDED' : 'INTERNAL_NOTE_ADDED',
        actorId: principal.userId,
        metadata: {
          commentId: created.id,
          visibility: dto.visibility,
          ...(sanitizedCc.length > 0 ? { cc: sanitizedCc } : {}),
        },
      });

      await this.emit(tx, tenantId, 'ticket.commented', ticketId, {
        ticketId,
        commentId: created.id,
        visibility: dto.visibility,
        authorId: principal.userId,
        isFirstResponse: isFirstStaffReply,
      });

      // Outbound email notification for staff public comments on email/support tickets:
      if (isPublic && isStaff) {
        const emailText = this.stripHtmlToPlainText(cleanedBody);
        const emailHtml = `
<div dir="ltr" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 14px; line-height: 1.6; color: #1e293b; width: 100%; max-width: 100%;">
  <div style="font-size: 14px; line-height: 1.6; color: #1e293b; width: 100%; max-width: 100%;">${this.formatEmailBodyHtml(cleanedBody)}</div>
</div>`.trim();

        // Load outgoing attachments if any were attached to this comment
        let outboundAttachments: Array<{ filename: string; content: Buffer; contentType?: string }> | undefined;
        if (dto.attachments && dto.attachments.length > 0) {
          const assetsToLoad = await tx.mediaAsset.findMany({
            where: { commentId: created.id, tenantId },
            select: { originalFilename: true, mimeType: true, storageKey: true },
          });
          const loaded = await Promise.all(
            assetsToLoad.map(async (a) => {
              try {
                const buffer = await this.storage.getObjectBuffer(a.storageKey);
                return {
                  filename: a.originalFilename || 'attachment',
                  content: buffer,
                  contentType: a.mimeType,
                };
              } catch (err) {
                this.logger.error({ err, storageKey: a.storageKey }, 'Failed to load attachment buffer for outbound email');
                return null;
              }
            }),
          );
          outboundAttachments = loaded.filter((a): a is NonNullable<typeof a> => a !== null);
        }

        pendingReplyMail = {
          ticketId,
          prismaClient: this.prisma.client,
          mailService: this.mailService,
          logger: this.logger,
          channel: ticket.channel,
          message: {
            to: {
              email: ticket.requester.email,
              name: ticket.requester.fullName,
            },
            ...(sanitizedCc.length > 0 ? { cc: sanitizedCc } : {}),
            subject: buildTicketSubject(
              ticket.number,
              ticket.subject,
              Boolean((ticket.customFields as Record<string, any> | null)?.emailMessageId),
            ),
            text: emailText,
            html: emailHtml,
            tag: 'ticket.reply',
            ...(outboundAttachments && outboundAttachments.length > 0 ? { attachments: outboundAttachments } : {}),
          },
          ...(dto.cc !== undefined ? { extraCustomFieldsOnPersist: { emailCc: sanitizedCc } } : {}),
          errorLogMessage: 'Failed to send outbound reply email to customer',
        };
      }

      // =========================================================================
      // Handle @Mentions: In-App DB Notifications & Outbound Email Notification
      // =========================================================================
      if (cleanedBody.includes('@')) {
        const mentionedUserIds = new Set<string>();
        const mentionedEmails = new Set<string>();

        const userIdMatches = Array.from(cleanedBody.matchAll(/data-user-id="([a-f0-9-]+)"/gi));
        for (const m of userIdMatches) {
          if (m[1]) mentionedUserIds.add(m[1]);
        }

        const userEmailMatches = Array.from(cleanedBody.matchAll(/data-user-email="([^"]+)"/gi));
        for (const m of userEmailMatches) {
          if (m[1]) mentionedEmails.add(m[1].toLowerCase().trim());
        }

        const allActiveStaff = await tx.user.findMany({
          where: {
            tenantId,
            deletedAt: null,
            status: 'ACTIVE',
            kind: 'STAFF',
            id: { not: principal.userId }, // Never notify author
          },
          select: { id: true, fullName: true, email: true },
        });

        const mentionedStaff = allActiveStaff.filter((staff) => {
          if (mentionedUserIds.has(staff.id)) return true;
          if (mentionedEmails.has(staff.email.toLowerCase())) return true;
          const name = staff.fullName?.trim();
          if (name && cleanedBody.includes(`@${name}`)) return true;
          if (staff.email && cleanedBody.includes(`@${staff.email}`)) return true;
          return false;
        });

        if (mentionedStaff.length > 0) {
          const authorName = principal.fullName || principal.email || 'A team member';
          const isInternalNote = dto.visibility === 'INTERNAL';
          const noteLabel = isInternalNote ? 'an internal note' : 'a reply';

          // 1. Create in-app Notification records in DB for offline/online persistence
          await tx.notification.createMany({
            data: mentionedStaff.map((staff) => ({
              tenantId,
              userId: staff.id,
              channel: 'IN_APP',
              status: 'PENDING',
              eventType: 'ticket.mention',
              title: `💬 ${authorName} mentioned you`,
              body: `Mentioned you in ${noteLabel} on Ticket #${ticket.number}`,
              linkUrl: `/tickets/${ticketId}`,
              resourceType: 'ticket',
              resourceId: ticketId,
            })),
          });

          // 2. Load the full conversation trail (initial customer request + all replies & notes up to this mention)
          const allComments = await tx.ticketComment.findMany({
            where: { ticketId, tenantId },
            orderBy: { createdAt: 'asc' },
            select: {
              id: true,
              body: true,
              visibility: true,
              createdAt: true,
              author: { select: { fullName: true, email: true, kind: true } },
            },
          });

          const formatTimestamp = (d: Date | string) =>
            new Date(d).toLocaleString('en-US', {
              timeZone: 'Asia/Kolkata',
              month: 'short',
              day: 'numeric',
              year: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
              hour12: true,
            }) + ' IST';

          // Build Trail items HTML & plain text
          const trailHtmlParts: string[] = [];
          const trailTextParts: string[] = [];

          // 1. Initial Ticket Creation (Customer Description / Email)
          const requesterName = ticket.requester?.fullName || ticket.requester?.email || 'Customer';
          const initialTimeStr = formatTimestamp(ticket.createdAt);
          const initialCleanBody = this.stripHtmlToPlainText(ticket.description || '');
          const initialHtmlBody = this.formatEmailBodyHtml(ticket.description || 'No description provided');

          trailHtmlParts.push(`
            <div style="padding: 12px 14px; margin-bottom: 12px; border-left: 3px solid #64748b; background-color: #f8fafc; border-radius: 0 6px 6px 0;">
              <div style="margin-bottom: 6px; font-size: 12px; color: #475569;">
                <strong style="color: #0f172a;">${escapeHtml(requesterName)}</strong>
                <span style="display: inline-block; padding: 1px 7px; font-size: 10.5px; border-radius: 4px; background-color: #e2e8f0; color: #334155; font-weight: 700; margin-left: 6px;">Initial Ticket Request</span>
                <span style="font-size: 11px; color: #64748b; margin-left: 8px;">${escapeHtml(initialTimeStr)}</span>
              </div>
              <div style="font-size: 13.5px; line-height: 1.55; color: #1e293b;">
                ${initialHtmlBody}
              </div>
            </div>
          `);

          trailTextParts.push(
            `[Initial Request] - ${requesterName} (${initialTimeStr}):\n${initialCleanBody}`,
          );

          // 2. All comments / notes up to this moment
          for (const c of allComments) {
            const cAuthor = c.author?.fullName || c.author?.email || 'Team Member';
            const cTimeStr = formatTimestamp(c.createdAt);
            const isNote = c.visibility === 'INTERNAL';
            const isCurrentMentionNote = c.id === created.id;

            const badgeBgColor = isCurrentMentionNote
              ? '#fef3c7'
              : isNote
                ? '#fef3c7'
                : '#e0f2fe';
            const badgeTextColor = isCurrentMentionNote
              ? '#92400e'
              : isNote
                ? '#92400e'
                : '#0369a1';
            const badgeLabel = isCurrentMentionNote
              ? isNote
                ? 'Private Note (Mentioned You)'
                : 'Reply (Mentioned You)'
              : isNote
                ? 'Private Internal Note'
                : 'Public Reply';

            const borderLeftColor = isCurrentMentionNote
              ? '#f59e0b'
              : isNote
                ? '#d97706'
                : '#2563eb';
            const blockBgColor = isCurrentMentionNote
              ? '#fffbeb'
              : isNote
                ? '#fffdf5'
                : '#f8fafc';

            const cCleanBody = this.stripHtmlToPlainText(c.body);
            const cHtmlBody = this.formatEmailBodyHtml(c.body);

            trailHtmlParts.push(`
              <div style="padding: 12px 14px; margin-bottom: 12px; border-left: 3px solid ${borderLeftColor}; background-color: ${blockBgColor}; border-radius: 0 6px 6px 0;">
                <div style="margin-bottom: 6px; font-size: 12px; color: #475569;">
                  <strong style="color: #0f172a;">${escapeHtml(cAuthor)}</strong>
                  <span style="display: inline-block; padding: 1px 7px; font-size: 10.5px; border-radius: 4px; background-color: ${badgeBgColor}; color: ${badgeTextColor}; font-weight: 700; margin-left: 6px;">${badgeLabel}</span>
                  <span style="font-size: 11px; color: #64748b; margin-left: 8px;">${escapeHtml(cTimeStr)}</span>
                </div>
                <div style="font-size: 13.5px; line-height: 1.55; color: #1e293b;">
                  ${cHtmlBody}
                </div>
              </div>
            `);

            trailTextParts.push(
              `[${badgeLabel}] - ${cAuthor} (${cTimeStr}):\n${cCleanBody}`,
            );
          }

          const conversationTrailHtml = trailHtmlParts.join('');
          const conversationTrailText = trailTextParts.join('\n\n--------------------\n\n');

          const appUrl = (process.env.CONSOLE_URL || '').replace(/\/+$/, '');
          const ticketLinkUrl = `${appUrl}/tickets/${ticketId}`;

          // 3. Outbound email alert to mentioned staff via donotreply SMTP
          for (const staff of mentionedStaff) {
            const emailSubject = `[Ticket #${ticket.number}] ${authorName} mentioned you in ${noteLabel}: ${ticket.subject}`;
            const notificationHtml = renderTicketNotificationEmail({
              title: `${authorName} mentioned you on Ticket #${ticket.number}`,
              recipientName: staff.fullName || staff.email,
              message: `<strong>${escapeHtml(authorName)}</strong> mentioned you in ${isInternalNote ? '<span style="color:#d97706;font-weight:700;">a private internal note</span>' : 'a reply'} on Ticket <strong>#${ticket.number}</strong>:`,
              noteFromTeam: this.formatEmailBodyHtml(cleanedBody),
              conversationTrailHtml,
              ctaButtonText: 'Open Ticket in ABI Desk',
              ctaButtonUrl: ticketLinkUrl,
              ticketNumber: String(ticket.number),
              ticketSubject: ticket.subject,
              statusLabel: ticket.status || 'Open',
              statusType: ticket.status === 'RESOLVED' ? 'resolved' : ticket.status === 'CLOSED' ? 'closed' : 'default',
              subFooterNote: `This is an automated mail. Please do not reply directly to this email. Log in to ABI Desk to view Ticket #${ticket.number} and respond.`,
            });

            // Send via system do-not-reply SMTP (donotreply@abi-health.in)
            this.mailService
              .send({
                to: { email: staff.email, name: staff.fullName },
                subject: emailSubject,
                text: `Hello ${staff.fullName || staff.email},\n\n${authorName} mentioned you in ${noteLabel} on Ticket #${ticket.number} (${ticket.subject}):\n\n${this.stripHtmlToPlainText(cleanedBody)}\n\nView Ticket: ${ticketLinkUrl}\n\n========================================\nCOMPLETE TICKET TRAIL & CONVERSATION HISTORY\n========================================\n\n${conversationTrailText}\n\n(This is an automated notification from donotreply. Please do not reply directly to this email.)`,
                html: notificationHtml,
                tag: 'ticket.mention',
              })
              .catch((err) => {
                this.logger.error({ err, staffId: staff.id }, 'Failed to send mention notification email');
              });
          }
        }
      }

      return {
        ...created,
        cc: sanitizedCc,
      };
    });

    if (pendingReplyMail) {
      sendThreadedTicketMail(pendingReplyMail);
    }

    await this.audit.record({
      action: dto.visibility === 'INTERNAL' ? 'ticket.note_added' : 'ticket.comment_added',
      resourceType: 'ticket',
      resourceId: ticketId,
      resourceLabel: ticket.number,
      tenantId,
      actorId: principal.userId,
      actorEmail: principal.email,
    });

    if (principal.userId) {
      await this.markAsReadQuietly(tenantId, principal.userId, ticketId);
    }

    if (this.gateway) {
      const ticketProduct = (ticket as any).customFields?.product || (ticket as any).product;
      const ticketProductId = (ticket as any).team?.productId || (ticket as any).productId;
      this.gateway.broadcastTicketCommented(tenantId, ticketId, comment, ticket.number, ticketProduct, ticketProductId, ticket);
    }

    return comment;
  }

  /**
   * Lists comments, filtered by what the caller may see.
   *
   * The visibility filter is applied server-side and cannot be widened by a query
   * parameter - passing `visibility=INTERNAL` without the permission narrows to
   * nothing rather than escalating.
   */
  async listComments(principal: AuthenticatedPrincipal, ticketId: string, query: ListCommentsDto) {
    await this.ensureTicketExistsAndScoped(principal, ticketId);

    const mayReadInternal = canReadInternalNotes(toPolicySubject(principal));

    // The effective filter is the intersection of what was asked for and what the
    // caller may see - never the union. A caller without the permission who asks for
    // INTERNAL gets an empty list, not a silent downgrade to PUBLIC: returning
    // public comments in response to a request for internal ones would be a
    // misleading answer, and returning internal ones would be a leak.
    const requestedInternalWithoutPermission = query.visibility === 'INTERNAL' && !mayReadInternal;

    const visibilityFilter: Prisma.TicketCommentWhereInput = mayReadInternal
      ? query.visibility
        ? { visibility: query.visibility }
        : {}
      : { visibility: 'PUBLIC' };

    const where: Prisma.TicketCommentWhereInput = {
      ticketId,
      deletedAt: null,
      ...visibilityFilter,
      // Matches nothing, without needing a separate early-return branch.
      ...(requestedInternalWithoutPermission ? { id: { in: [] } } : {}),
    };

    const skip = (query.page - 1) * query.pageSize;

    const [comments, total, commentEvents] = await Promise.all([
      this.prisma.client.ticketComment.findMany({
        where,
        orderBy: { createdAt: 'asc' },
        skip,
        take: query.pageSize,
        select: {
          id: true,
          body: true,
          bodyFormat: true,
          visibility: true,
          isSystem: true,
          systemLabel: true,
          editedAt: true,
          createdAt: true,
          author: { select: { id: true, fullName: true, email: true, kind: true } },
          mediaAssets: {
            select: { id: true, originalFilename: true, mimeType: true },
          },
        },
      }),
      this.prisma.client.ticketComment.count({ where }),
      this.prisma.client.ticketEvent.findMany({
        where: {
          ticketId,
          type: { in: ['COMMENT_ADDED', 'INTERNAL_NOTE_ADDED'] },
        },
        select: { metadata: true },
      }),
    ]);

    const ccMap = new Map<string, string[]>();
    for (const ev of commentEvents) {
      const meta = ev.metadata as any;
      if (meta?.commentId && Array.isArray(meta.cc) && meta.cc.length > 0) {
        ccMap.set(meta.commentId, meta.cc);
      }
    }

    const commentsWithCc = comments.map((c) => ({
      ...c,
      cc: ccMap.get(c.id) || [],
    }));

    return { comments: commentsWithCc, total, page: query.page, pageSize: query.pageSize };
  }

  // =========================================================================
  // Watchers and tags
  // =========================================================================

  async addWatcher(principal: AuthenticatedPrincipal, ticketId: string, userId?: string) {
    const tenantId = this.requireTenant(principal);
    const ticket = await this.findByIdOrThrow(principal, ticketId);
    const target = userId ?? principal.userId;

    if (target !== principal.userId && !principal.permissions.has('ticket:update:tenant')) {
      throw AppException.permissionDenied('You may only add yourself as a watcher.');
    }

    await this.prisma.run(async (tx) => {
      const existing = await tx.ticketWatcher.findFirst({
        where: { ticketId, userId: target },
        select: { id: true },
      });

      // Idempotent: watching twice is a no-op, not a 409. The client may retry.
      if (existing) return;

      await tx.ticketWatcher.create({ data: { tenantId, ticketId, userId: target } });

      await this.recordEvent(tx, {
        tenantId,
        ticketId,
        type: 'WATCHER_ADDED',
        actorId: principal.userId,
        toValue: target,
      });
    });

    return { ticketId, number: ticket.number, watching: true };
  }

  async removeWatcher(principal: AuthenticatedPrincipal, ticketId: string, userId?: string) {
    const tenantId = this.requireTenant(principal);
    await this.findByIdOrThrow(principal, ticketId);
    const target = userId ?? principal.userId;

    if (target !== principal.userId && !principal.permissions.has('ticket:update:tenant')) {
      throw AppException.permissionDenied('You may only remove yourself as a watcher.');
    }

    await this.prisma.run(async (tx) => {
      const deleted = await tx.ticketWatcher.deleteMany({ where: { ticketId, userId: target } });

      if (deleted.count > 0) {
        await this.recordEvent(tx, {
          tenantId,
          ticketId,
          type: 'WATCHER_REMOVED',
          actorId: principal.userId,
          fromValue: target,
        });
      }
    });

    return { ticketId, watching: false };
  }

  async addTags(principal: AuthenticatedPrincipal, ticketId: string, tags: string[]) {
    const tenantId = this.requireTenant(principal);
    const ticket = await this.findByIdOrThrow(principal, ticketId);

    await this.prisma.run((tx) => this.attachTags(tx, tenantId, ticketId, tags, principal.userId));

    await this.audit.record({
      action: 'ticket.tagged',
      resourceType: 'ticket',
      resourceId: ticketId,
      resourceLabel: ticket.number,
      tenantId,
      actorId: principal.userId,
      changes: { tags: { from: null, to: tags } },
    });

    return this.findByIdOrThrow(principal, ticketId);
  }

  async removeTag(principal: AuthenticatedPrincipal, ticketId: string, slug: string) {
    const tenantId = this.requireTenant(principal);
    await this.findByIdOrThrow(principal, ticketId);

    await this.prisma.run(async (tx) => {
      const tag = await tx.tag.findFirst({
        where: { tenantId, slug: slugify(slug) },
        select: { id: true, name: true },
      });

      if (!tag) return;

      const deleted = await tx.ticketTag.deleteMany({ where: { ticketId, tagId: tag.id } });

      if (deleted.count > 0) {
        // Keep the denormalised counter honest; tag pickers order by it.
        await tx.tag.update({
          where: { id: tag.id },
          data: { usageCount: { decrement: 1 } },
        });

        await this.recordEvent(tx, {
          tenantId,
          ticketId,
          type: 'TAG_REMOVED',
          actorId: principal.userId,
          fromValue: tag.name,
        });
      }
    });

    return this.findByIdOrThrow(principal, ticketId);
  }

  /** Relates two tickets. Both must be inside the caller's scope. */
  async link(
    principal: AuthenticatedPrincipal,
    ticketId: string,
    targetId: string,
    type: 'RELATED' | 'DUPLICATE_OF' | 'BLOCKS' | 'BLOCKED_BY' | 'CAUSED_BY' | 'MERGED_INTO',
  ) {
    const tenantId = this.requireTenant(principal);

    if (ticketId === targetId) {
      throw AppException.badRequest('A ticket cannot be linked to itself.');
    }

    // Resolving both through the scoped reader is what stops a link being used to
    // discover the existence of a ticket the caller cannot see.
    const [source, target] = await Promise.all([
      this.findByIdOrThrow(principal, ticketId),
      this.findByIdOrThrow(principal, targetId),
    ]);

    await this.prisma.run(async (tx) => {
      const existing = await tx.ticketLink.findFirst({
        where: { sourceId: ticketId, targetId, type },
        select: { id: true },
      });

      if (existing) return;

      await tx.ticketLink.create({
        data: { tenantId, sourceId: ticketId, targetId, type, createdById: principal.userId },
      });

      await this.recordEvent(tx, {
        tenantId,
        ticketId,
        type: 'LINKED',
        actorId: principal.userId,
        toValue: target.number,
        metadata: { linkType: type, targetTicketId: targetId },
      });
    });

    return { source: source.number, target: target.number, type };
  }

  /**
   * Merges one or more secondary tickets into a primary master ticket.
   * - Creates TicketLink (MERGED_INTO) records
   * - Adds internal notes summarizing the merge on all involved tickets
   * - Transitions secondary tickets to CLOSED
   * - Emits MERGED ticket events for audit timeline
   */
  async merge(principal: AuthenticatedPrincipal, dto: MergeTicketsDto) {
    const tenantId = this.requireTenant(principal);
    const { primaryTicketId, secondaryTicketIds, note } = dto;

    if (secondaryTicketIds.includes(primaryTicketId)) {
      throw AppException.badRequest('Primary ticket cannot be included in secondary tickets to merge.');
    }

    const uniqueSecondaryIds = Array.from(new Set(secondaryTicketIds));
    if (uniqueSecondaryIds.length === 0) {
      throw AppException.badRequest('At least one secondary ticket is required to merge.');
    }

    const primary = await this.findByIdOrThrow(principal, primaryTicketId);
    const secondaries = await Promise.all(
      uniqueSecondaryIds.map((id) => this.findByIdOrThrow(principal, id)),
    );

    await this.prisma.run(async (tx) => {
      const secondarySummaries: string[] = [];

      for (const sec of secondaries) {
        // 1. Create or ensure TicketLink
        const existingLink = await tx.ticketLink.findFirst({
          where: { sourceId: sec.id, targetId: primary.id, type: 'MERGED_INTO' },
        });

        if (!existingLink) {
          await tx.ticketLink.create({
            data: {
              tenantId,
              sourceId: sec.id,
              targetId: primary.id,
              type: 'MERGED_INTO',
              createdById: principal.userId,
            },
          });
        }

        // 2. Close secondary ticket
        await tx.ticket.update({
          where: { id: sec.id },
          data: {
            status: 'CLOSED',
            closedAt: new Date(),
            lastActivityAt: new Date(),
          },
        });

        // 3. Record MERGED event on secondary ticket
        await this.recordEvent(tx, {
          tenantId,
          ticketId: sec.id,
          type: 'MERGED',
          actorId: principal.userId,
          toValue: primary.number,
          metadata: {
            action: 'MERGED_INTO_PRIMARY',
            primaryTicketId: primary.id,
            primaryTicketNumber: primary.number,
            previousStatus: sec.status,
            note,
          },
        });

        secondarySummaries.push(
          `- **#${sec.number}**: ${sec.subject} (Requester: ${sec.requester?.fullName || sec.requester?.email || 'Unknown'})`,
        );
      }

      await tx.ticket.update({
        where: { id: primary.id },
        data: {
          lastActivityAt: new Date(),
        },
      });

      // 4. Record MERGED event on primary ticket
      await this.recordEvent(tx, {
        tenantId,
        ticketId: primary.id,
        type: 'MERGED',
        actorId: principal.userId,
        toValue: secondaries.map((s) => s.number).join(', '),
        metadata: {
          action: 'MERGED_SECONDARY_TICKETS',
          secondaryTicketIds: secondaries.map((s) => s.id),
          secondaryTicketNumbers: secondaries.map((s) => s.number),
          note,
        },
      });
    });

    return this.findByIdOrThrow(principal, primary.id);
  }

  /**
   * Unmerges a secondary ticket from a primary ticket.
   * - Deletes MERGED_INTO TicketLink
   * - Reopens secondary ticket to OPEN
   * - Emits REOPENED and LINKED timeline events
   */
  async unmerge(principal: AuthenticatedPrincipal, primaryTicketId: string, dto: UnmergeTicketDto) {
    const tenantId = this.requireTenant(principal);
    const { secondaryTicketId, note } = dto;

    const [primary, secondary] = await Promise.all([
      this.findByIdOrThrow(principal, primaryTicketId),
      this.findByIdOrThrow(principal, secondaryTicketId),
    ]);

    await this.prisma.run(async (tx) => {
      // 1. Delete merge link
      await tx.ticketLink.deleteMany({
        where: {
          sourceId: secondary.id,
          targetId: primary.id,
          type: 'MERGED_INTO',
        },
      });

      // 2. Find pre-merge status if available
      const lastMergeEvent = await tx.ticketEvent.findFirst({
        where: {
          ticketId: secondary.id,
          type: 'MERGED',
        },
        orderBy: { createdAt: 'desc' },
      });
      const restoredStatus = (lastMergeEvent?.metadata as any)?.previousStatus || 'OPEN';

      // 3. Reopen secondary ticket to its exact pre-merge status
      await tx.ticket.update({
        where: { id: secondary.id },
        data: {
          status: restoredStatus,
          closedAt: null,
          reopenedAt: new Date(),
          reopenCount: { increment: 1 },
          lastActivityAt: new Date(),
        },
      });

      await tx.ticket.update({
        where: { id: primary.id },
        data: {
          lastActivityAt: new Date(),
        },
      });

      // 4. Record events
      await this.recordEvent(tx, {
        tenantId,
        ticketId: secondary.id,
        type: 'REOPENED',
        actorId: principal.userId,
        toValue: restoredStatus,
        metadata: {
          action: 'UNMERGED_FROM_PRIMARY',
          primaryTicketId: primary.id,
          primaryTicketNumber: primary.number,
          restoredStatus,
          note,
        },
      });

      await this.recordEvent(tx, {
        tenantId,
        ticketId: primary.id,
        type: 'LINKED',
        actorId: principal.userId,
        fromValue: secondary.number,
        metadata: {
          action: 'UNMERGED_SECONDARY_TICKET',
          secondaryTicketId: secondary.id,
          secondaryTicketNumber: secondary.number,
          note,
        },
      });
    });

    return this.findByIdOrThrow(principal, primary.id);
  }

  /**
   * Splits a specific comment into a new standalone ticket (Zoho Desk model).
   * - Creates new Ticket with the comment content as its initial description
   * - Sets requester to the comment author (if customer) or source ticket requester
   * - Links parent ticket and split ticket via TicketLink (RELATED)
   * - Emits audit events on both parent and split tickets
   * - Initializes SLA clocks for the new ticket
   */
  async split(principal: AuthenticatedPrincipal, sourceTicketId: string, dto: SplitTicketDto) {
    const tenantId = this.requireTenant(principal);
    const { commentId, subject, description, priority, type, category, subcategory, tier, organization, product, teamId, assigneeId } = dto;

    const source = await this.findByIdOrThrow(principal, sourceTicketId);

    // Find the comment in the database
    const comment = await this.prisma.client.ticketComment.findFirst({
      where: {
        id: commentId,
        ticketId: source.id,
        tenantId,
      },
      include: {
        author: {
          select: { id: true, email: true, fullName: true, kind: true },
        },
      },
    });

    if (!comment) {
      throw AppException.notFound('Comment not found on the specified ticket.');
    }

    // Determine requester: if comment author is CUSTOMER, use author; else fallback to source ticket's requester
    const requesterId = comment.author?.kind === 'CUSTOMER' ? comment.author.id : source.requester?.id || principal.userId;

    const createdSplitTicket = await this.prisma.run(async (tx) => {
      const brandId = source.brandId;

      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { ticketPrefix: true },
      });

      const sequence = await this.prisma.nextTicketSequence(tx, tenantId);
      const number = `${tenant.ticketPrefix}-${sequence}`;

      const targetPriority = priority || source.priority || 'NORMAL';
      const targetType = type || source.type || 'INCIDENT';
      const targetCategory = category !== undefined ? category : source.category;
      const targetSubcategory = subcategory !== undefined ? subcategory : source.subcategory;
      const targetTier = tier || 'L1';

      const customFields = (source.customFields && typeof source.customFields === 'object') ? { ...(source.customFields as any) } : {};
      if (organization !== undefined) {
        if (organization) customFields.organization = organization;
        else delete customFields.organization;
      }
      if (product !== undefined) {
        if (product) customFields.product = product;
        else delete customFields.product;
      }

      const finalDescription = (description && description.trim().length > 0) ? description.trim() : comment.body;

      const created = await tx.ticket.create({
        data: {
          tenantId,
          brandId,
          number,
          sequence,
          subject: subject.trim(),
          description: finalDescription,
          priority: targetPriority,
          type: targetType,
          channel: source.channel || 'EMAIL',
          category: targetCategory ?? null,
          subcategory: targetSubcategory ?? null,
          requesterId,
          status: assigneeId ? 'OPEN' : 'NEW',
          tier: targetTier,
          teamId: teamId ?? null,
          assigneeId: assigneeId ?? null,
          lastActivityAt: new Date(),
          customFields: customFields as Prisma.InputJsonValue,
        },
        select: { id: true, number: true, subject: true, status: true, priority: true, tier: true },
      });

      // Link source ticket -> new split ticket (RELATED)
      await tx.ticketLink.create({
        data: {
          tenantId,
          sourceId: source.id,
          targetId: created.id,
          type: 'RELATED',
          createdById: principal.userId,
        },
      });

      // Record CREATED event on new ticket
      await this.recordEvent(tx, {
        tenantId,
        ticketId: created.id,
        type: 'CREATED',
        actorId: principal.userId,
        toValue: created.number,
        metadata: {
          action: 'SPLIT_FROM_PARENT',
          parentTicketId: source.id,
          parentTicketNumber: source.number,
          commentId: comment.id,
          channel: source.channel,
          priority: targetPriority,
          ...(customFields.organization ? { organization: customFields.organization } : {}),
          ...(customFields.product ? { productName: customFields.product } : {}),
        },
      });

      // Record LINKED event on parent ticket
      await this.recordEvent(tx, {
        tenantId,
        ticketId: source.id,
        type: 'LINKED',
        actorId: principal.userId,
        toValue: created.number,
        metadata: {
          action: 'SPLIT_TO_NEW_TICKET',
          splitTicketId: created.id,
          splitTicketNumber: created.number,
          commentId: comment.id,
        },
      });

      await this.applyAutoDomainTags(tx, tenantId, created.id, requesterId);
      if (targetCategory) {
        await this.applyAutoCategoryKeywords(tx, tenantId, created.id, created.subject, comment.body, customFields);
      }

      await this.sla.initializeClocksForTicket(tx, tenantId, {
        id: created.id,
        number: created.number,
        priority: created.priority,
        brandId,
        category: targetCategory,
        createdAt: new Date(),
      });

      return created;
    });

    return this.findByIdOrThrow(principal, createdSplitTicket.id);
  }

  /**
   * Permanently deletes a single ticket and safely cleans up all relations/foreign keys.
   */
  async deleteTicket(principal: AuthenticatedPrincipal, ticketId: string) {
    const isAdmin =
      principal.isPlatformAdmin ||
      principal.roles.some((r) =>
        ['ADMIN', 'TENANT_ADMIN', 'PLATFORM_ADMIN', 'SUPER_ADMIN'].includes(r.toUpperCase()),
      );
    if (!isAdmin) {
      throw AppException.permissionDenied('Delete is allowed to admin role only');
    }

    const tenantId = this.requireTenant(principal);
    const ticket = await this.findByIdOrThrow(principal, ticketId);

    return this.prisma.run(async (tx) => {
      // 1. Unlink chat conversations
      await tx.chatConversation.updateMany({
        where: { ticketId: ticket.id },
        data: { ticketId: null },
      });

      // 2. Delete ticket links (both source and target)
      await tx.ticketLink.deleteMany({
        where: {
          OR: [{ sourceId: ticket.id }, { targetId: ticket.id }],
        },
      });

      // 3. Delete approval decisions and requests
      const approvalRequests = await tx.approvalRequest.findMany({
        where: { ticketId: ticket.id },
        select: { id: true },
      });
      if (approvalRequests.length > 0) {
        await tx.approvalDecision.deleteMany({
          where: { requestId: { in: approvalRequests.map((r) => r.id) } },
        });
      }
      await tx.approvalRequest.deleteMany({ where: { ticketId: ticket.id } });

      // 4. Delete child entities & notifications
      await tx.notification.deleteMany({ where: { tenantId, resourceId: ticket.id } });
      await tx.ticketWatcher.deleteMany({ where: { ticketId: ticket.id } });
      await tx.ticketTag.deleteMany({ where: { ticketId: ticket.id } });
      await tx.ticketComment.deleteMany({ where: { ticketId: ticket.id } });
      await tx.ticketEvent.deleteMany({ where: { ticketId: ticket.id } });
      await tx.mediaAsset.deleteMany({ where: { ticketId: ticket.id } });
      await tx.diagnosticBundle.deleteMany({ where: { ticketId: ticket.id } });
      await tx.csatResponse.deleteMany({ where: { ticketId: ticket.id } });
      await tx.ticketSlaState.deleteMany({ where: { ticketId: ticket.id } });
      await tx.slaEvent.deleteMany({ where: { ticketId: ticket.id } });
      await tx.automationRun.deleteMany({ where: { ticketId: ticket.id } });

      // 5. Delete ticket itself
      await tx.ticket.delete({
        where: { id: ticket.id },
      });

      await this.audit.record({
        action: 'ticket.deleted',
        resourceType: 'ticket',
        resourceId: ticket.id,
        resourceLabel: ticket.number,
        tenantId,
        actorId: principal.userId,
      });

      return { success: true, message: `Ticket ${ticket.number} deleted successfully.` };
    });
  }

  /**
   * Permanently deletes multiple tickets in bulk and safely cleans up all relations/foreign keys.
   */
  async bulkDelete(principal: AuthenticatedPrincipal, ticketIds: string[]) {
    const isAdmin =
      principal.isPlatformAdmin ||
      principal.roles.some((r) =>
        ['ADMIN', 'TENANT_ADMIN', 'PLATFORM_ADMIN', 'SUPER_ADMIN'].includes(r.toUpperCase()),
      );
    if (!isAdmin) {
      throw AppException.permissionDenied('Delete is allowed to admin role only');
    }

    const tenantId = this.requireTenant(principal);
    const uniqueIds = Array.from(new Set(ticketIds));
    if (uniqueIds.length === 0) {
      throw AppException.badRequest('At least one ticket ID is required.');
    }

    // Verify tickets belong to this tenant
    const existingTickets = await this.prisma.client.ticket.findMany({
      where: { id: { in: uniqueIds }, tenantId },
      select: { id: true, number: true },
    });

    if (existingTickets.length === 0) {
      throw AppException.notFound('None of the specified tickets were found.');
    }

    const foundIds = existingTickets.map((t) => t.id);

    return this.prisma.run(async (tx) => {
      // 1. Unlink chat conversations
      await tx.chatConversation.updateMany({
        where: { ticketId: { in: foundIds } },
        data: { ticketId: null },
      });

      // 2. Delete ticket links (both source and target)
      await tx.ticketLink.deleteMany({
        where: {
          OR: [{ sourceId: { in: foundIds } }, { targetId: { in: foundIds } }],
        },
      });

      // 3. Delete approval decisions and requests
      const approvalRequests = await tx.approvalRequest.findMany({
        where: { ticketId: { in: foundIds } },
        select: { id: true },
      });
      if (approvalRequests.length > 0) {
        await tx.approvalDecision.deleteMany({
          where: { requestId: { in: approvalRequests.map((r) => r.id) } },
        });
      }
      await tx.approvalRequest.deleteMany({ where: { ticketId: { in: foundIds } } });

      // 4. Delete child entities & notifications
      await tx.notification.deleteMany({ where: { tenantId, resourceId: { in: foundIds } } });
      await tx.ticketWatcher.deleteMany({ where: { ticketId: { in: foundIds } } });
      await tx.ticketTag.deleteMany({ where: { ticketId: { in: foundIds } } });
      await tx.ticketComment.deleteMany({ where: { ticketId: { in: foundIds } } });
      await tx.ticketEvent.deleteMany({ where: { ticketId: { in: foundIds } } });
      await tx.mediaAsset.deleteMany({ where: { ticketId: { in: foundIds } } });
      await tx.diagnosticBundle.deleteMany({ where: { ticketId: { in: foundIds } } });
      await tx.csatResponse.deleteMany({ where: { ticketId: { in: foundIds } } });
      await tx.ticketSlaState.deleteMany({ where: { ticketId: { in: foundIds } } });
      await tx.slaEvent.deleteMany({ where: { ticketId: { in: foundIds } } });
      await tx.automationRun.deleteMany({ where: { ticketId: { in: foundIds } } });

      // 5. Delete tickets
      const deleted = await tx.ticket.deleteMany({
        where: { id: { in: foundIds }, tenantId },
      });

      await this.audit.record({
        action: 'ticket.bulk_deleted',
        resourceType: 'ticket',
        resourceId: foundIds.join(','),
        resourceLabel: `${deleted.count} tickets deleted`,
        tenantId,
        actorId: principal.userId,
      });

      return {
        success: true,
        count: deleted.count,
        message: `Successfully deleted ${deleted.count} ticket(s).`,
      };
    });
  }

  // =========================================================================
  // Internals
  // =========================================================================

  private requireTenant(principal: AuthenticatedPrincipal): string {
    if (!principal.tenantId) {
      throw new AppException(
        ErrorCode.TENANT_CONTEXT_MISSING,
        400,
        'This operation requires a tenant context. Platform operators must act within a tenant.',
      );
    }

    return principal.tenantId;
  }

  /** Resolves the target brand, defaulting to the tenant's default brand. */
  private async resolveBrandId(
    tx: TenantTransaction,
    tenantId: string,
    requested?: string,
  ): Promise<string> {
    if (requested) {
      const brand = await tx.brand.findFirst({
        where: { id: requested, tenantId, deletedAt: null, isActive: true },
        select: { id: true },
      });

      if (!brand) {
        throw AppException.unprocessable('Unknown or inactive brand.', [
          { path: 'brandId', message: 'not found for this tenant' },
        ]);
      }

      return brand.id;
    }

    const fallback = await tx.brand.findFirst({
      where: { tenantId, isDefault: true, deletedAt: null },
      select: { id: true },
    });

    if (!fallback) {
      // Fallback to any non-deleted brand for this tenant
      const anyBrand = await tx.brand.findFirst({
        where: { tenantId, deletedAt: null },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      if (anyBrand) {
        return anyBrand.id;
      }

      // Auto-provision a default brand if none exists so inbound ticketing never crashes
      const autoBrand = await tx.brand.create({
        data: {
          tenantId,
          slug: 'default',
          name: 'Default Brand',
          isDefault: true,
        },
        select: { id: true },
      });
      return autoBrand.id;
    }

    return fallback.id;
  }

  /** Creates tags on demand and links them, keeping the usage counter accurate. */
  private async attachTags(
    tx: TenantTransaction,
    tenantId: string,
    ticketId: string,
    names: string[],
    actorId: string,
  ): Promise<void> {
    for (const rawName of [...new Set(names)]) {
      const name = rawName.trim();
      if (!name) continue;

      const slug = slugify(name);

      const tag = await tx.tag.upsert({
        where: { tenantId_slug: { tenantId, slug } },
        update: {},
        create: { tenantId, name, slug },
        select: { id: true, name: true },
      });

      const existing = await tx.ticketTag.findFirst({
        where: { ticketId, tagId: tag.id },
        select: { ticketId: true },
      });

      if (existing) continue;

      await tx.ticketTag.create({
        data: { tenantId, ticketId, tagId: tag.id, addedById: actorId },
      });

      await tx.tag.update({ where: { id: tag.id }, data: { usageCount: { increment: 1 } } });

      await this.recordEvent(tx, {
        tenantId,
        ticketId,
        type: 'TAG_ADDED',
        actorId,
        toValue: tag.name,
      });
    }
  }

  /** List all tags for the tenant with usage counts and auto-tagging domain rules. */
  async listTags(principal: AuthenticatedPrincipal) {
    const tenantId = this.requireTenant(principal);
    return this.prisma.client.tag.findMany({
      where: { tenantId },
      orderBy: [{ usageCount: 'desc' }, { name: 'asc' }],
    });
  }

  /** Creates a new tag or updates its domain rules. */
  async createTag(principal: AuthenticatedPrincipal, dto: CreateTagDto) {
    const tenantId = this.requireTenant(principal);
    const slug = slugify(dto.name);
    return this.prisma.client.tag.upsert({
      where: { tenantId_slug: { tenantId, slug } },
      update: {
        name: dto.name,
        color: dto.color ?? undefined,
        domains: dto.domains !== undefined ? dto.domains : undefined,
        organization: dto.organization !== undefined ? dto.organization : undefined,
        product: dto.product !== undefined ? dto.product : undefined,
      },
      create: {
        tenantId,
        name: dto.name,
        slug,
        color: dto.color ?? '#64748B',
        domains: dto.domains ?? null,
        organization: dto.organization ?? null,
        product: dto.product ?? null,
      },
    });
  }

  /** Updates an existing tag by id. */
  async updateTag(principal: AuthenticatedPrincipal, id: string, dto: UpdateTagDto) {
    const tenantId = this.requireTenant(principal);
    const existing = await this.prisma.client.tag.findFirstOrThrow({
      where: { id, tenantId },
    });

    const slug = dto.name ? slugify(dto.name) : undefined;
    return this.prisma.client.tag.update({
      where: { id: existing.id },
      data: {
        name: dto.name ?? undefined,
        slug,
        color: dto.color ?? undefined,
        domains: dto.domains !== undefined ? dto.domains : undefined,
        organization: dto.organization !== undefined ? dto.organization : undefined,
        product: dto.product !== undefined ? dto.product : undefined,
      },
    });
  }

  /** Deletes a tag by id. */
  async deleteTag(principal: AuthenticatedPrincipal, id: string) {
    const tenantId = this.requireTenant(principal);
    const existing = await this.prisma.client.tag.findFirstOrThrow({
      where: { id, tenantId },
    });
    await this.prisma.client.tag.delete({
      where: { id: existing.id },
    });
  }

  /** List all ticket categories for the tenant with usage counts and keyword rules. */
  async listCategories(principal: AuthenticatedPrincipal) {
    const tenantId = this.requireTenant(principal);
    const categoryDelegate = (this.prisma.client as any).category;
    return categoryDelegate.findMany({
      where: { tenantId },
      orderBy: [{ usageCount: 'desc' }, { name: 'asc' }],
    });
  }

  /** Creates a new category or updates its keyword rules. */
  async createCategory(principal: AuthenticatedPrincipal, dto: CreateCategoryDto) {
    const tenantId = this.requireTenant(principal);
    const slug = slugify(dto.name);
    const categoryDelegate = (this.prisma.client as any).category;
    return categoryDelegate.upsert({
      where: { tenantId_slug: { tenantId, slug } },
      update: {
        name: dto.name,
        color: dto.color ?? undefined,
        keywords: dto.keywords !== undefined ? dto.keywords : undefined,
      },
      create: {
        tenantId,
        name: dto.name,
        slug,
        color: dto.color ?? '#6366f1',
        keywords: dto.keywords ?? null,
      },
    });
  }

  /** Updates an existing category by id. */
  async updateCategory(principal: AuthenticatedPrincipal, id: string, dto: UpdateCategoryDto) {
    const tenantId = this.requireTenant(principal);
    const categoryDelegate = (this.prisma.client as any).category;
    const existing = await categoryDelegate.findFirstOrThrow({
      where: { id, tenantId },
    });

    const slug = dto.name ? slugify(dto.name) : undefined;
    return categoryDelegate.update({
      where: { id: existing.id },
      data: {
        name: dto.name ?? undefined,
        slug,
        color: dto.color ?? undefined,
        keywords: dto.keywords !== undefined ? dto.keywords : undefined,
      },
    });
  }

  /** Deletes a category by id. */
  async deleteCategory(principal: AuthenticatedPrincipal, id: string) {
    const tenantId = this.requireTenant(principal);
    const categoryDelegate = (this.prisma.client as any).category;
    const existing = await categoryDelegate.findFirstOrThrow({
      where: { id, tenantId },
    });
    await categoryDelegate.delete({
      where: { id: existing.id },
    });
  }

  /** List all client organizations for the tenant. */
  async listOrganizations(principal: AuthenticatedPrincipal) {
    const tenantId = this.requireTenant(principal);
    const orgDelegate = (this.prisma.client as any).organization;
    return orgDelegate.findMany({
      where: { tenantId },
      orderBy: [{ name: 'asc' }],
    });
  }

  /** Creates a new organization or updates an existing one by slug. */
  async createOrganization(principal: AuthenticatedPrincipal, dto: CreateOrganizationDto) {
    const tenantId = this.requireTenant(principal);
    const slug = slugify(dto.name);
    const orgDelegate = (this.prisma.client as any).organization;
    return orgDelegate.upsert({
      where: { tenantId_slug: { tenantId, slug } },
      update: {
        name: dto.name,
        domains: dto.domains !== undefined ? dto.domains : undefined,
        description: dto.description !== undefined ? dto.description : undefined,
        website: dto.website !== undefined ? dto.website : undefined,
        contactName: dto.contactName !== undefined ? dto.contactName : undefined,
        contactEmail: dto.contactEmail !== undefined ? dto.contactEmail : undefined,
        contactPhone: dto.contactPhone !== undefined ? dto.contactPhone : undefined,
        product: dto.product !== undefined ? dto.product : undefined,
      },
      create: {
        tenantId,
        name: dto.name,
        slug,
        domains: dto.domains ?? null,
        description: dto.description ?? null,
        website: dto.website ?? null,
        contactName: dto.contactName ?? null,
        contactEmail: dto.contactEmail || null,
        contactPhone: dto.contactPhone ?? null,
        product: dto.product ?? null,
      },
    });
  }

  /** Updates an organization by id. */
  async updateOrganization(principal: AuthenticatedPrincipal, id: string, dto: UpdateOrganizationDto) {
    const tenantId = this.requireTenant(principal);
    const orgDelegate = (this.prisma.client as any).organization;
    const existing = await orgDelegate.findFirstOrThrow({
      where: { id, tenantId },
    });

    const slug = dto.name ? slugify(dto.name) : undefined;
    return orgDelegate.update({
      where: { id: existing.id },
      data: {
        name: dto.name ?? undefined,
        slug,
        domains: dto.domains !== undefined ? dto.domains : undefined,
        description: dto.description !== undefined ? dto.description : undefined,
        website: dto.website !== undefined ? dto.website : undefined,
        contactName: dto.contactName !== undefined ? dto.contactName : undefined,
        contactEmail: dto.contactEmail !== undefined ? (dto.contactEmail || null) : undefined,
        contactPhone: dto.contactPhone !== undefined ? dto.contactPhone : undefined,
        product: dto.product !== undefined ? dto.product : undefined,
      },
    });
  }

  /** Deletes an organization by id. */
  async deleteOrganization(principal: AuthenticatedPrincipal, id: string) {
    const tenantId = this.requireTenant(principal);
    const orgDelegate = (this.prisma.client as any).organization;
    const existing = await orgDelegate.findFirstOrThrow({
      where: { id, tenantId },
    });
    await orgDelegate.delete({
      where: { id: existing.id },
    });
  }

  /** Bulk imports / upserts multiple organizations for the tenant. */
  async bulkImportOrganizations(principal: AuthenticatedPrincipal, items: CreateOrganizationDto[]) {
    const tenantId = this.requireTenant(principal);
    const orgDelegate = (this.prisma.client as any).organization;
    let created = 0;
    let updated = 0;

    for (const dto of items) {
      if (!dto.name || !dto.name.trim()) continue;
      const slug = slugify(dto.name);

      const existing = await orgDelegate.findUnique({
        where: { tenantId_slug: { tenantId, slug } },
      });

      if (existing) {
        // Merge domains
        const existingDomains = (existing.domains || '')
          .split(/[\s,;]+/)
          .map((d: string) => d.trim().toLowerCase().replace(/^@/, ''))
          .filter(Boolean);
        const incomingDomains = (dto.domains || '')
          .split(/[\s,;]+/)
          .map((d: string) => d.trim().toLowerCase().replace(/^@/, ''))
          .filter(Boolean);

        for (const d of incomingDomains) {
          if (!existingDomains.includes(d)) {
            existingDomains.push(d);
          }
        }

        await orgDelegate.update({
          where: { id: existing.id },
          data: {
            domains: existingDomains.join(', ') || null,
            website: dto.website !== undefined && dto.website !== null && dto.website !== '' ? dto.website : existing.website,
            description: dto.description !== undefined && dto.description !== null && dto.description !== '' ? dto.description : existing.description,
            contactName: dto.contactName !== undefined && dto.contactName !== null && dto.contactName !== '' ? dto.contactName : existing.contactName,
            contactEmail: dto.contactEmail !== undefined && dto.contactEmail !== null && dto.contactEmail !== '' ? (dto.contactEmail || null) : existing.contactEmail,
            contactPhone: dto.contactPhone !== undefined && dto.contactPhone !== null && dto.contactPhone !== '' ? dto.contactPhone : existing.contactPhone,
            product: dto.product !== undefined && dto.product !== null && dto.product !== '' ? dto.product : existing.product,
          },
        });
        updated++;
      } else {
        await orgDelegate.create({
          data: {
            tenantId,
            name: dto.name.trim(),
            slug,
            domains: dto.domains ?? null,
            description: dto.description ?? null,
            website: dto.website ?? null,
            contactName: dto.contactName ?? null,
            contactEmail: dto.contactEmail || null,
            contactPhone: dto.contactPhone ?? null,
            product: dto.product ?? null,
          },
        });
        created++;
      }
    }

    return { total: items.length, created, updated };
  }

  /** Bulk deletes organizations by ids. */
  async bulkDeleteOrganizations(principal: AuthenticatedPrincipal, ids: string[]) {
    const tenantId = this.requireTenant(principal);
    const orgDelegate = (this.prisma.client as any).organization;
    const res = await orgDelegate.deleteMany({
      where: {
        id: { in: ids },
        tenantId,
      },
    });
    return { count: res.count };
  }

  /** Automatically matches ticket subject, description, and custom fields against category keyword rules. */
  private async applyAutoCategoryKeywords(
    tx: TenantTransaction,
    tenantId: string,
    ticketId: string,
    subject: string,
    description?: string | null,
    customFields?: any,
  ): Promise<void> {
    try {
      const currentTicket = await tx.ticket.findUnique({
        where: { id: ticketId },
        select: { category: true },
      });
      if (currentTicket?.category) return;

      const categoryDelegate = (tx as any).category || (this.prisma.client as any).category;
      const allCategories = await categoryDelegate.findMany({
        where: { tenantId, keywords: { not: null } },
      });

      if (allCategories.length === 0) return;

      const searchableText = [
        subject || '',
        description || '',
        typeof customFields === 'object' && customFields !== null
          ? JSON.stringify(customFields)
          : String(customFields || ''),
      ]
        .join(' ')
        .toLowerCase();

      for (const cat of allCategories) {
        if (!cat.keywords) continue;
        const keywordList = Array.from<string>(
          new Set(
            cat.keywords
              .split(/[,;\n]+/)
              .map((k: string) => k.toLowerCase().trim())
              .filter((k: string) => k.length >= 2),
          ),
        );

        const isMatch = keywordList.some((kw: string) => {
          if (kw.length < 2) return false;
          // Word boundary or substring match in content
          return searchableText.includes(kw);
        });

        if (isMatch) {
          await tx.ticket.update({
            where: { id: ticketId },
            data: { category: cat.name },
          });

          await categoryDelegate.update({
            where: { id: cat.id },
            data: { usageCount: { increment: 1 } },
          });

          await this.recordEvent(tx, {
            tenantId,
            ticketId,
            type: 'CATEGORY_CHANGED',
            toValue: cat.name,
            metadata: { autoCategoryRule: cat.name },
          });

          break; // Stop after first matched category
        }
      }
    } catch (err) {
      this.logger.warn({ err, ticketId }, 'Failed to apply auto category keywords');
    }
  }

  /** Automatically matches requester email or email domain against organization directory and tag auto-rules and returns detected mappings. */
  private async detectAutoDomainMappings(
    tx: TenantTransaction,
    tenantId: string,
    requesterEmail: string,
  ): Promise<{ organization?: string; product?: string; matchingTags: Array<{ id: string; name: string }> }> {
    try {
      if (!requesterEmail || !requesterEmail.includes('@')) return { matchingTags: [] };

      const cleanEmail = requesterEmail.toLowerCase().trim();
      const emailDomain = cleanEmail.split('@')[1]?.toLowerCase().trim();
      if (!emailDomain) return { matchingTags: [] };

      let organization: string | undefined;
      let product: string | undefined;
      const matchingTags: Array<{ id: string; name: string }> = [];

      // 1. Check all registered Client Organizations for this tenant
      const allOrgs = await tx.organization.findMany({
        where: { tenantId },
      });

      for (const org of allOrgs) {
        let isMatch = false;

        // A. Match against domains list (e.g. "apollohospitals.com, apollo.org" or "@apollohospitals.com")
        if (org.domains) {
          const domainList = org.domains
            .split(/[\s,;]+/)
            .map((d) => d.toLowerCase().trim().replace(/^@/, '').replace(/^\*\.?/, ''))
            .filter(Boolean);

          isMatch = domainList.some((rule) => {
            return rule === cleanEmail || rule === emailDomain || emailDomain.endsWith(`.${rule}`);
          });
        }

        // B. Match against contactEmail
        if (!isMatch && org.contactEmail) {
          const contactEmailClean = org.contactEmail.toLowerCase().trim();
          if (contactEmailClean === cleanEmail) {
            isMatch = true;
          }
        }

        // C. Match against website
        if (!isMatch && org.website) {
          const rawWebsite = org.website;
          const hostPart = rawWebsite.replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0] || '';
          const websiteDomain = hostPart.toLowerCase().trim();
          if (websiteDomain && (websiteDomain === emailDomain || emailDomain.endsWith(`.${websiteDomain}`))) {
            isMatch = true;
          }
        }

        // D. Match against slug / name if domain is a direct match (e.g. user@apollohospitals.com -> apollo-hospitals)
        if (!isMatch) {
          const domainPrefix = emailDomain.split('.')[0] || '';
          const orgSlugClean = org.slug.toLowerCase().replace(/[^a-z0-9]/g, '');
          const orgNameClean = org.name.toLowerCase().replace(/[^a-z0-9]/g, '');
          if (domainPrefix && (orgSlugClean === domainPrefix || orgNameClean === domainPrefix)) {
            isMatch = true;
          }
        }

        if (isMatch) {
          if (!organization) organization = org.name;
          if (org.product && !product) product = org.product;
          break;
        }
      }

      // 2. Check Tag Auto-Rules (with associated organization / product mappings)
      const allTags = await tx.tag.findMany({
        where: { tenantId, domains: { not: null } },
      });

      for (const tag of allTags) {
        if (!tag.domains) continue;
        const ruleList = tag.domains
          .split(/[\s,;]+/)
          .map((d) => d.toLowerCase().trim().replace(/^@/, '').replace(/^\*\.?/, ''))
          .filter(Boolean);

        const isMatch = ruleList.some((rule) => {
          return rule === cleanEmail || rule === emailDomain || emailDomain.endsWith(`.${rule}`);
        });

        if (isMatch) {
          matchingTags.push({ id: tag.id, name: tag.name });
          if (tag.organization && !organization) organization = tag.organization;
          if (tag.product && !product) product = tag.product;
        }
      }

      return { organization, product, matchingTags };
    } catch {
      return { matchingTags: [] };
    }
  }

  /** Automatically matches requester email or email domain against tag auto-rules and tags ticket. */
  private async applyAutoDomainTags(
    tx: TenantTransaction,
    tenantId: string,
    ticketId: string,
    requesterId: string,
  ): Promise<void> {
    try {
      const requester = await tx.user.findUnique({
        where: { id: requesterId },
        select: { email: true },
      });
      if (!requester?.email || !requester.email.includes('@')) return;

      const requesterEmail = requester.email.toLowerCase().trim();
      const emailDomain = requesterEmail.split('@')[1]?.toLowerCase().trim();
      if (!emailDomain) return;

      const autoMappings = await this.detectAutoDomainMappings(tx, tenantId, requesterEmail);

      // Link matched tags
      for (const tag of autoMappings.matchingTags) {
        const existing = await tx.ticketTag.findFirst({
          where: { ticketId, tagId: tag.id },
          select: { ticketId: true },
        });
        if (!existing) {
          await tx.ticketTag.create({
            data: { tenantId, ticketId, tagId: tag.id },
          });
          await tx.tag.update({
            where: { id: tag.id },
            data: { usageCount: { increment: 1 } },
          });
          await this.recordEvent(tx, {
            tenantId,
            ticketId,
            type: 'TAG_ADDED',
            toValue: tag.name,
            metadata: { autoTagRule: requesterEmail },
          });
        }
      }

      // Ensure ticket has auto-mapped organization and/or product in customFields
      if (autoMappings.organization || autoMappings.product) {
        const ticketRecord = await tx.ticket.findUnique({
          where: { id: ticketId },
          select: { customFields: true },
        });
        const currentFields = (ticketRecord?.customFields && typeof ticketRecord.customFields === 'object'
          ? { ...(ticketRecord.customFields as Record<string, any>) }
          : {}) as Record<string, any>;

        let fieldsUpdated = false;
        if (autoMappings.organization && !currentFields.organization) {
          currentFields.organization = autoMappings.organization;
          fieldsUpdated = true;
        }
        if (autoMappings.product && !currentFields.product) {
          currentFields.product = autoMappings.product;
          fieldsUpdated = true;
        }

        if (fieldsUpdated) {
          await tx.ticket.update({
            where: { id: ticketId },
            data: { customFields: currentFields as Prisma.InputJsonValue },
          });
        }
      }
    } catch (err) {
      this.logger.warn({ err, ticketId }, 'Failed to apply auto domain tags');
    }
  }

  /**
   * Intelligently detects organization/hospital/client name from sender email domain.
   * Special domain mappings for known hospital groups + dynamic title-casing for corporate/hospital domains.
   */
  detectOrganizationFromEmail(email: string): string | null {
    if (!email || !email.includes('@')) return null;
    const domain = email.split('@')[1]?.toLowerCase().trim();
    if (!domain) return null;

    // Common public email providers to ignore
    const genericProviders = [
      'gmail.com',
      'yahoo.com',
      'hotmail.com',
      'outlook.com',
      'icloud.com',
      'aol.com',
      'protonmail.com',
      'zoho.com',
      'mail.com',
      'yandex.com',
      'abi-health.com',
      'abihealth.in',
    ];
    if (genericProviders.includes(domain)) return null;

    // Known healthcare & enterprise hospital domain overrides
    const domainMap: Record<string, string> = {
      'sriramachandra.edu.in': 'Sri Ramachandra Medical Center',
      'srmc.org': 'Sri Ramachandra Medical Center',
      'kdhospital.com': 'Kusum Dhirajlal Hospital',
      'kusum.org': 'Kusum Dhirajlal Hospital',
      'apollohospitals.com': 'Apollo Hospitals',
      'fortishealthcare.com': 'Fortis Healthcare',
      'manipalhospitals.com': 'Manipal Hospitals',
      'narayanahealth.org': 'Narayana Health',
      'maxhealthcare.com': 'Max Healthcare',
      'asterdmhealthcare.com': 'Aster DM Healthcare',
      'medanta.org': 'Medanta - The Medicity',
    };

    if (domainMap[domain]) {
      return domainMap[domain];
    }

    // Auto-generate clean organization name from domain (e.g. "kdhospital.in" -> "Kd Hospital")
    const mainPart = domain.split('.')[0];
    if (!mainPart || mainPart.length < 3) return null;

    return mainPart
      .replace(/[-_]+/g, ' ')
      .split(' ')
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');
  }

  /** Appends a timeline event. */
  private async recordEvent(
    tx: TenantTransaction,
    event: {
      tenantId: string;
      ticketId: string;
      type: TicketEventType;
      actorId?: string | null;
      actorLabel?: string | null;
      fromValue?: string | null;
      toValue?: string | null;
      metadata?: Prisma.InputJsonValue;
    },
  ): Promise<void> {
    await tx.ticketEvent.create({
      data: {
        tenantId: event.tenantId,
        ticketId: event.ticketId,
        type: event.type,
        actorId: event.actorId ?? null,
        actorType: event.actorId ? 'USER' : 'SYSTEM',
        actorLabel: event.actorLabel ?? null,
        fromValue: event.fromValue ?? null,
        toValue: event.toValue ?? null,
        ...(event.metadata ? { metadata: event.metadata } : {}),
      },
    });
  }

  /**
   * Writes a transactional outbox row.
   *
   * Committed with the domain change, published later by the worker. Enqueueing
   * directly would risk losing the event if the process died between the commit and
   * the enqueue - which is exactly what makes webhook delivery untrustworthy.
   */
  private async emit(
    tx: TenantTransaction,
    tenantId: string,
    eventType: string,
    aggregateId: string,
    payload: Prisma.InputJsonValue,
  ): Promise<void> {
    await tx.outboxEvent.create({
      data: { tenantId, eventType, aggregateType: 'ticket', aggregateId, payload },
    });
  }

  private buildWhere(
    principal: AuthenticatedPrincipal,
    query: ListTicketsDto,
    scopeFilter: Prisma.TicketWhereInput,
  ): Prisma.TicketWhereInput {
    const where: Prisma.TicketWhereInput = { deletedAt: null, ...scopeFilter };

    if (query.status?.length) where.status = { in: query.status };
    if (query.priority?.length) where.priority = { in: query.priority };
    if (query.tier?.length) where.tier = { in: query.tier };
    if (query.type?.length) where.type = { in: query.type };
    if (query.channel?.length) where.channel = { in: query.channel };

    if (query.assignee === 'me') {
      where.assigneeId = principal.userId;
    } else if (query.assigneeId) {
      const ids = query.assigneeId.split(',').map((s) => s.trim()).filter(Boolean);
      where.assigneeId = ids.length > 1 ? { in: ids } : ids[0];
    }

    if (query.unassigned) where.assigneeId = null;
    if (query.requesterId) where.requesterId = query.requesterId;

    if (query.queueId) {
      const qIds = query.queueId.split(',').map((s) => s.trim()).filter(Boolean);
      where.queueId = qIds.length > 1 ? { in: qIds } : qIds[0];
    }

    if (query.teamId) {
      const tIds = query.teamId.split(',').map((s) => s.trim()).filter(Boolean);
      where.teamId = tIds.length > 1 ? { in: tIds } : tIds[0];
    }

    if (query.brandId) where.brandId = query.brandId;

    if (query.category) {
      const cats = query.category.split(',').map((s) => s.trim()).filter(Boolean);
      where.category = cats.length > 1 ? { in: cats } : cats[0];
    }

    if (query.openOnly) {
      where.status = { notIn: ['CLOSED', 'CANCELLED', 'RESOLVED'] };
    }

    if (query.breached) {
      // A breach is recorded on the SLA clock, not the ticket, so this filters
      // through the relation rather than a denormalised flag that could drift.
      where.slaStates = { some: { status: 'BREACHED' } };
    }

    if (query.tag) {
      const tagSlugs = query.tag.split(',').map((s) => slugify(s.trim())).filter(Boolean);
      if (tagSlugs.length > 1) {
        where.tags = { some: { tag: { slug: { in: tagSlugs } } } };
      } else if (tagSlugs.length === 1) {
        where.tags = { some: { tag: { slug: tagSlugs[0] } } };
      }
    }

    const andFilters: Prisma.TicketWhereInput[] = [];

    if (query.organization) {
      const orgs = query.organization.split(',').map((s) => s.trim()).filter(Boolean);
      if (orgs.length > 1) {
        andFilters.push({
          OR: orgs.map((org) => ({
            customFields: { path: ['organization'], string_contains: org },
          })),
        });
      } else if (orgs.length === 1) {
        andFilters.push({
          customFields: { path: ['organization'], string_contains: orgs[0] },
        });
      }
    }

    if (query.product) {
      const prods = query.product.split(',').map((s) => s.trim()).filter(Boolean);
      if (prods.length > 1) {
        andFilters.push({
          OR: prods.map((prod) => ({
            customFields: { path: ['product'], string_contains: prod },
          })),
        });
      } else if (prods.length === 1) {
        andFilters.push({
          customFields: { path: ['product'], string_contains: prods[0] },
        });
      }
    }

    if (andFilters.length > 0) {
      where.AND = [
        ...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []),
        ...andFilters,
      ];
    }

    if (query.createdAfter || query.createdBefore) {
      where.createdAt = {
        ...(query.createdAfter ? { gte: query.createdAfter } : {}),
        ...(query.createdBefore ? { lte: query.createdBefore } : {}),
      };
    }

    return where;
  }

  private buildOrderBy(query: ListTicketsDto): Prisma.TicketOrderByWithRelationInput[] {
    const direction = query.order;

    switch (query.sort) {
      case 'priority':
        // Enum ordering follows declaration order (LOW..CRITICAL), so descending puts
        // the most urgent first. `id` breaks ties for a stable page boundary.
        return [{ priority: direction }, { lastActivityAt: 'desc' }, { id: 'asc' }];
      case 'number':
        return [{ sequence: direction }, { id: 'asc' }];
      case 'createdAt':
        return [{ createdAt: direction }, { id: 'asc' }];
      case 'updatedAt':
        return [{ updatedAt: direction }, { id: 'asc' }];
      case 'relevance':
      case 'lastActivityAt':
      default:
        return [{ lastActivityAt: direction }, { id: 'asc' }];
    }
  }

  /**
   * Full-text & structured search path.
   *
   * Searches across the full tenant backlog first (ranked by relevance + recency),
   * then intersects matching candidate IDs with Prisma's `where` (RBAC scope +
   * active tab/queue filters) so tickets beyond row 5,000 are never dropped.
   *
   * `websearch_to_tsquery` is used rather than `to_tsquery` because it accepts what
   * users actually type - quoted phrases, `or`, a stray hyphen - instead of throwing a
   * syntax error on unbalanced input.
   */
  private async searchList(
    principal: AuthenticatedPrincipal,
    query: ListTicketsDto,
    where: Prisma.TicketWhereInput,
  ) {
    const term = query.q!.trim();
    const cleanNumberTerm = term.replace(/^#/, '') || term;
    const skip = (query.page - 1) * query.pageSize;
    const likePattern = `%${term}%`;
    const numberLikePattern = `%${cleanNumberTerm}%`;

    const candidates = await this.prisma.client.$queryRaw<Array<{ id: string; rank: number }>>`
      SELECT t.id,
        (
          COALESCE(ts_rank(t."searchVector", websearch_to_tsquery('english', ${term})), 0.0) +
          CASE WHEN t.number ILIKE ${numberLikePattern} THEN 3.0 ELSE 0.0 END +
          CASE WHEN u.email ILIKE ${likePattern} THEN 2.5 ELSE 0.0 END +
          CASE WHEN u."fullName" ILIKE ${likePattern} THEN 2.0 ELSE 0.0 END +
          CASE WHEN EXISTS (
            SELECT 1 FROM ticket_tag tt 
            JOIN tag tg ON tt."tagId" = tg.id 
            WHERE tt."ticketId" = t.id AND (tg.name ILIKE ${likePattern} OR tg.slug ILIKE ${likePattern})
          ) THEN 2.0 ELSE 0.0 END +
          CASE WHEN t."customFields"::text ILIKE ${likePattern} THEN 1.0 ELSE 0.0 END
        )::float AS rank
      FROM ticket t
      LEFT JOIN "user" u ON t."requesterId" = u.id
      WHERE t."deletedAt" IS NULL
        AND (
          t."searchVector" @@ websearch_to_tsquery('english', ${term})
          OR t.number ILIKE ${numberLikePattern}
          OR u.email ILIKE ${likePattern}
          OR u."fullName" ILIKE ${likePattern}
          OR t."customFields"::text ILIKE ${likePattern}
          OR EXISTS (
            SELECT 1 FROM ticket_tag tt 
            JOIN tag tg ON tt."tagId" = tg.id 
            WHERE tt."ticketId" = t.id AND (tg.name ILIKE ${likePattern} OR tg.slug ILIKE ${likePattern})
          )
        )
      ORDER BY rank DESC, t."lastActivityAt" DESC
      LIMIT 5000
    `;

    if (candidates.length === 0) {
      return { tickets: [], total: 0, page: query.page, pageSize: query.pageSize, pages: 0 };
    }

    const candidateIds = candidates.map((row) => row.id);
    const allowedRows = await this.prisma.client.ticket.findMany({
      where: { AND: [where, { id: { in: candidateIds } }] },
      select: { id: true },
    });

    const allowedSet = new Set(allowedRows.map((row) => row.id));
    const rankedAllowedIds = candidateIds.filter((id) => allowedSet.has(id));
    const count = rankedAllowedIds.length;
    const pagedIds = rankedAllowedIds.slice(skip, skip + query.pageSize);

    const rows =
      pagedIds.length > 0
        ? await this.prisma.client.ticket.findMany({
            where: { id: { in: pagedIds } },
            select: TICKET_LIST_SELECT,
          })
        : [];

    // Restore relevance order, which `findMany` does not preserve.
    const byId = new Map(rows.map((row) => [row.id, row]));
    const tickets = pagedIds
      .map((id) => byId.get(id))
      .filter((row): row is (typeof rows)[number] => row !== undefined);

    const ticketsWithCc = await this.attachCreationCc(tickets);
    const enrichedTickets = await this.attachTimeMetrics(ticketsWithCc);
    const withReadState = await this.attachReadState(principal, enrichedTickets);

    return {
      tickets: withReadState,
      total: count,
      page: query.page,
      pageSize: query.pageSize,
      pages: Math.ceil(count / query.pageSize),
    };
  }

  async createFromInboundEmail(payload: {
    from: string;
    to: string;
    originalRecipient?: string;
    mailboxHash?: string;
    subject: string;
    body: string;
    attachments?: Array<{
      file_name?: string;
      fileName?: string;
      filename?: string;
      name?: string;
      content_type?: string;
      contentType?: string;
      type?: string;
      content?: string;
      data?: string;
      base64?: string;
      size?: number;
    }>;
    inReplyTo?: string;
    references?: string;
    messageId?: string;
    cc?: string[];
  }) {
    const senderEmail = parseEmailAddress(payload.from);
    if (isSystemRobotEmail(senderEmail)) {
      this.logger.warn({ senderEmail }, 'Inbound email from system/robot address dropped in ticket.service');
      return null;
    }
    const senderName = parseEmailName(payload.from);

    const recipient = parseEmailAddress(payload.to);
    const origRecipient = payload.originalRecipient ? parseEmailAddress(payload.originalRecipient) : undefined;
    const tenantSlug = resolveTenantSlug({
      recipient,
      originalRecipient: origRecipient,
      mailboxHash: payload.mailboxHash,
    });

    let pendingInboundAck: Parameters<typeof sendThreadedTicketMail>[0] | null = null;

    const ticket = await this.prisma.unsafeRawClient.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

      let tenant = tenantSlug
        ? await tx.tenant.findUnique({
          where: { slug: tenantSlug },
          select: { id: true, ticketPrefix: true },
        })
        : null;

      // Also check if slug matches a Brand slug or if recipient matches a Brand supportEmail
      if (!tenant && (tenantSlug || recipient || origRecipient)) {
        const brandMatch = await tx.brand.findFirst({
          where: {
            OR: [
              ...(tenantSlug ? [{ slug: tenantSlug }] : []),
              ...(recipient ? [{ supportEmail: recipient }] : []),
              ...(origRecipient ? [{ supportEmail: origRecipient }] : []),
            ],
            deletedAt: null,
          },
          select: {
            tenantId: true,
            tenant: { select: { id: true, ticketPrefix: true } },
          },
        });
        if (brandMatch?.tenant) {
          tenant = brandMatch.tenant;
        }
      }

      if (!tenant) {
        tenant = await tx.tenant.findFirst({
          where: { status: 'ACTIVE' },
          orderBy: { createdAt: 'asc' },
          select: { id: true, ticketPrefix: true },
        });
      }

      if (!tenant) {
        throw AppException.notFound(`No active tenant was found to receive this inbound email.`);
      }
      const tenantId = tenant.id;

      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'off', true)`;
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}::text, true)`;

      const brandId = await this.resolveBrandId(tx, tenantId);

      let requester = await tx.user.findFirst({
        where: { tenantId, email: senderEmail },
        select: { id: true },
      });

      if (!requester) {
        const guestRole = await tx.role.findUnique({
          where: { key: 'GUEST_CUSTOMER' },
          select: { id: true },
        });

        requester = await tx.user.create({
          data: {
            tenantId,
            email: senderEmail,
            fullName: senderName || senderEmail.split('@')[0] || 'Email Requester',
            kind: 'CUSTOMER',
            status: 'ACTIVE',
            emailVerifiedAt: new Date(),
            isAvailable: false,
            ...(guestRole ? {
              roles: {
                create: { roleId: guestRole.id, tenantId },
              },
            } : {}),
          },
          select: { id: true },
        });
      }

      // Check if this inbound email is a reply to an existing ticket.
      const subject = payload.subject || '';
      const cleanSubject = stripSubjectPrefixes(subject);
      const isReplyOrFwd = isReplySubject(subject) || Boolean(payload.inReplyTo || payload.references);

      let existingTicket: {
        id: string;
        status: any;
        number?: string;
        subject?: string;
        customFields?: any;
        requester?: { id?: string; email?: string | null } | null;
      } | null = null;

      // Strategy 1: Explicit Ticket Number in Subject (e.g. "[Ticket #ABI-4556]" or "ABI-4556")
      const subjectTicketMatch = subject.match(/\[Ticket #([A-Z0-9]+-\d+)\]/i) || subject.match(/\b([A-Z0-9]+-\d+)\b/i);
      if (subjectTicketMatch && subjectTicketMatch[1]) {
        const ticketNumber = subjectTicketMatch[1].toUpperCase();
        existingTicket = await tx.ticket.findFirst({
          where: { tenantId, number: ticketNumber, deletedAt: null },
          select: { id: true, status: true, number: true, subject: true, customFields: true, requester: { select: { id: true, email: true } } },
        });
      }

      // Strategy 2: Explicit Ticket Number in Quoted Email Body (e.g. "[Ticket #ABI-4556]" or "Ticket #ABI-4556")
      if (!existingTicket && payload.body) {
        const bodyTicketMatch = payload.body.match(/\[Ticket #([A-Z0-9]+-\d+)\]/i) || payload.body.match(/Ticket #\s*([A-Z0-9]+-\d+)/i);
        if (bodyTicketMatch && bodyTicketMatch[1]) {
          const ticketNumber = bodyTicketMatch[1].toUpperCase();
          existingTicket = await tx.ticket.findFirst({
            where: { tenantId, number: ticketNumber, deletedAt: null },
            select: { id: true, status: true, number: true, subject: true, customFields: true, requester: { select: { id: true, email: true } } },
          });
        }
      }

      // Strategy 3: Email Thread Subject Matching for this Requester
      // If it's a reply/forward (e.g. "Re: testing") or has In-Reply-To/References,
      // match against recent tickets created by the same requester with matching base subject.
      if (!existingTicket && cleanSubject && isReplyOrFwd) {
        const candidateTickets = await tx.ticket.findMany({
          where: {
            tenantId,
            requesterId: requester.id,
            deletedAt: null,
          },
          orderBy: { createdAt: 'desc' },
          take: 15,
          select: { id: true, status: true, number: true, subject: true, customFields: true, requester: { select: { id: true, email: true } } },
        });

        for (const candidate of candidateTickets) {
          const candidateClean = stripSubjectPrefixes(candidate.subject);
          if (candidateClean.toLowerCase() === cleanSubject.toLowerCase()) {
            existingTicket = candidate;
            break;
          }
        }
      }

      // Strategy 3B: CC Participant / Thread Matching
      // If the sender is not the original ticket creator, check if they were in the CC list
      // of an active/recent ticket with the matching base subject, or if the original requester
      // is present in the CC list of this email reply.
      if (!existingTicket && cleanSubject && isReplyOrFwd) {
        const recentTickets = await tx.ticket.findMany({
          where: {
            tenantId,
            deletedAt: null,
            createdAt: { gte: new Date(Date.now() - 60 * 24 * 60 * 60 * 1000) },
          },
          orderBy: { createdAt: 'desc' },
          take: 50,
          select: {
            id: true,
            status: true,
            number: true,
            subject: true,
            customFields: true,
            requester: { select: { id: true, email: true } },
          },
        });

        const subjectMatchingCandidates = recentTickets.filter((t) => {
          const candidateClean = stripSubjectPrefixes(t.subject);
          return candidateClean.toLowerCase() === cleanSubject.toLowerCase();
        });

        if (subjectMatchingCandidates.length > 0) {
          const candidateIds = subjectMatchingCandidates.map((t) => t.id);

          // Fetch all CCs recorded on these candidate tickets (from creation and comment events)
          const ccEvents = await tx.ticketEvent.findMany({
            where: {
              ticketId: { in: candidateIds },
              type: { in: ['CREATED', 'COMMENT_ADDED'] },
            },
            select: { ticketId: true, metadata: true },
          });

          const ccByTicketId = new Map<string, Set<string>>();
          for (const ev of ccEvents) {
            const meta = ev.metadata as any;
            if (Array.isArray(meta?.cc) && meta.cc.length > 0) {
              let set = ccByTicketId.get(ev.ticketId);
              if (!set) {
                set = new Set<string>();
                ccByTicketId.set(ev.ticketId, set);
              }
              for (const email of meta.cc) {
                if (typeof email === 'string' && email.trim()) {
                  set.add(email.toLowerCase().trim());
                }
              }
            }
          }

          const normalizedSender = senderEmail.toLowerCase().trim();
          const incomingCcSet = new Set((payload.cc || []).map((e: string) => e.toLowerCase().trim()));

          for (const candidate of subjectMatchingCandidates) {
            const ticketCcs = ccByTicketId.get(candidate.id);
            // 1. Was the sender recorded in this ticket's CC list?
            const senderInTicketCc = ticketCcs ? ticketCcs.has(normalizedSender) : false;
            // 2. Or is the original requester of this ticket present in this email's CC list?
            const requesterInIncomingCc = candidate.requester?.email
              ? incomingCcSet.has(candidate.requester.email.toLowerCase().trim())
              : false;

            if (senderInTicketCc || requesterInIncomingCc) {
              existingTicket = candidate;
              break;
            }
          }

          // If still not matched, but there is exactly ONE ticket with this matching clean subject
          // and it is an email reply/forward (e.g. "Re: ..."), safely match it!
          if (!existingTicket && subjectMatchingCandidates.length === 1 && isReplyOrFwd && subjectMatchingCandidates[0]) {
            existingTicket = subjectMatchingCandidates[0];
          }
        }
      }

      if (existingTicket) {
        const createdComment = await tx.ticketComment.create({
          data: {
            tenantId,
            ticketId: existingTicket.id,
            authorId: requester.id,
            visibility: 'PUBLIC',
            body: payload.body || '(No content)',
            bodyFormat: 'PLAIN',
          },
          select: { id: true },
        });

        // Upload and record any attachments on the comment
        let commentAttachmentCount = 0;
        if (payload.attachments && payload.attachments.length > 0) {
          for (const att of payload.attachments) {
            const rawContent = att.content || att.data || att.base64 || (att as any).Content;
            if (!rawContent) continue;

            const filename = sanitizeFilename(att.file_name || att.fileName || att.filename || att.name || (att as any).Name || 'attachment');
            const mimeType = att.content_type || att.contentType || att.type || (att as any).ContentType || 'application/octet-stream';
            const buffer = Buffer.from(rawContent, 'base64');
            if (buffer.length === 0) continue;

            const cid = (att as any).cid || (att as any).ContentID || (att as any).content_id || (att as any).contentId;
            if (isSystemTemplateDecorativeAsset(filename, buffer, cid)) {
              continue;
            }

            const mediaId = randomUUID();
            const storageKey = buildInboundStorageKey(tenantId, mediaId, mimeType);
            const checksum = createHash('sha256').update(buffer).digest('hex');

            await this.storage.putObjectBuffer(storageKey, buffer, mimeType);

            await tx.mediaAsset.create({
              data: {
                id: mediaId,
                tenantId,
                ticketId: existingTicket.id,
                commentId: createdComment.id,
                uploadedById: requester.id,
                kind: 'ATTACHMENT',
                status: 'UPLOADED',
                storageKey,
                bucket: this.storage.bucket,
                originalFilename: filename,
                mimeType,
                declaredMimeType: mimeType,
                sizeBytes: BigInt(buffer.length),
                checksumSha256: checksum,
                scanStatus: 'CLEAN',
                uploadedAt: new Date(),
              },
            });
            commentAttachmentCount++;
          }
        }

        const shouldReopen = existingTicket.status === 'CLOSED' || existingTicket.status === 'RESOLVED';
        const existingCustom = (existingTicket.customFields as Record<string, any>) || {};

        // 1. Resolve ticket requester's email
        const ticketRequesterEmail = (existingTicket.requester?.email || '').toLowerCase().trim();

        // 2. Resolve support system emails to filter out
        const supportEmails = getKnownSupportEmails(recipient);
        if (origRecipient) {
          const parsedOrig = parseEmailAddress(origRecipient);
          if (parsedOrig) supportEmails.add(parsedOrig.toLowerCase().trim());
        }

        const isValidParticipantCc = (email: string) => {
          const lower = email.toLowerCase().trim();
          return (
            Boolean(lower) &&
            lower !== ticketRequesterEmail &&
            !supportEmails.has(lower) &&
            !isSystemRobotEmail(lower)
          );
        };

        // 3. Existing CCs on ticket
        let currentTicketCcs: string[] = [];
        if (Array.isArray(existingCustom.emailCc)) {
          currentTicketCcs = existingCustom.emailCc;
        } else {
          const createdEv = await tx.ticketEvent.findFirst({
            where: { ticketId: existingTicket.id, type: 'CREATED' },
            select: { metadata: true },
          });
          const meta = createdEv?.metadata as any;
          if (Array.isArray(meta?.cc)) {
            currentTicketCcs = meta.cc;
          }
        }

        // 4. Clean incoming CCs from this reply message
        const incomingRawCcs: string[] = Array.isArray(payload.cc) ? payload.cc : [];
        const incomingCleanCcs = incomingRawCcs
          .filter((e): e is string => typeof e === 'string' && isValidParticipantCc(e))
          .map((e) => e.trim());

        // 5. Merge existing CCs with incoming CCs (Union without duplicates)
        // If the sender was already a CC on this ticket, they remain in the ticket's active CC list!
        const mergedCcMap = new Map<string, string>();
        for (const e of currentTicketCcs) {
          if (typeof e === 'string' && isValidParticipantCc(e)) {
            mergedCcMap.set(e.toLowerCase().trim(), e.trim());
          }
        }
        for (const e of incomingCleanCcs) {
          mergedCcMap.set(e.toLowerCase().trim(), e.trim());
        }
        const mergedTicketCcs = Array.from(mergedCcMap.values());

        // 6. Comment metadata CC: Only record CCs that are NOT the ticket requester and NOT the sender
        const normalizedSender = senderEmail.toLowerCase().trim();
        const commentEventCcs = incomingCleanCcs.filter((e) => e.toLowerCase().trim() !== normalizedSender);

        let updatedCustom: Record<string, any> = {
          ...existingCustom,
          ...(mergedTicketCcs.length > 0 || Array.isArray(existingCustom.emailCc) ? { emailCc: mergedTicketCcs } : {}),
        };
        if (payload.messageId) {
          updatedCustom = recordOutboundMessageId(updatedCustom, payload.messageId);
        }

        await tx.ticket.update({
          where: { id: existingTicket.id },
          data: {
            ...(shouldReopen ? { status: 'OPEN' } : {}),
            lastActivityAt: new Date(),
            publicCommentCount: { increment: 1 },
            lastCustomerReplyAt: new Date(),
            ...(commentAttachmentCount > 0 ? { attachmentCount: { increment: commentAttachmentCount } } : {}),
            customFields: updatedCustom,
          },
        });

        if (shouldReopen) {
          await this.recordEvent(tx, {
            tenantId,
            ticketId: existingTicket.id,
            type: 'STATUS_CHANGED',
            actorId: requester.id,
            fromValue: existingTicket.status,
            toValue: 'OPEN',
            metadata: { reason: 'Customer email reply received' },
          });
        }

        await this.recordEvent(tx, {
          tenantId,
          ticketId: existingTicket.id,
          type: 'COMMENT_ADDED',
          actorId: requester.id,
          metadata: {
            commentId: createdComment.id,
            visibility: 'PUBLIC',
            attachmentsAdded: commentAttachmentCount,
            ...(commentEventCcs.length > 0 ? { cc: commentEventCcs } : {}),
          },
        });

        await this.emit(tx, tenantId, 'ticket.commented', existingTicket.id, {
          ticketId: existingTicket.id,
          commentId: createdComment.id,
          visibility: 'PUBLIC',
          authorId: requester.id,
          isFirstResponse: false,
        });

        const ticketToReturn = await tx.ticket.findUniqueOrThrow({
          where: { id: existingTicket.id },
          select: { id: true, number: true, subject: true, status: true, priority: true },
        });

        if (this.gateway) {
          const prodTag = (existingTicket as any).customFields?.product || (existingTicket as any).product;
          const prodId = (existingTicket as any).team?.productId || (existingTicket as any).productId;
          this.gateway.broadcastTicketCommented(tenantId, existingTicket.id, {
            id: createdComment.id,
            body: payload.body,
            createdAt: new Date(),
            author: { id: requester.id, fullName: senderName || senderEmail.split('@')[0] || 'Customer', email: senderEmail },
            visibility: 'PUBLIC',
          }, existingTicket.number || ticketToReturn.number, prodTag, prodId, existingTicket);
          if (shouldReopen) {
            this.gateway.broadcastTicketUpdated(tenantId, existingTicket.id, {
              ...existingTicket,
              id: existingTicket.id,
              status: 'OPEN',
            });
          }
        }

        return ticketToReturn;
      }

      const sequence = await this.prisma.nextTicketSequence(tx, tenantId);
      const number = `${tenant.ticketPrefix}-${sequence}`;

      const autoMappings = await this.detectAutoDomainMappings(tx, tenantId, senderEmail);
      const autoOrg = autoMappings.organization || this.detectOrganizationFromEmail(senderEmail);
      const autoProd = autoMappings.product || null;

      const routing = await this.resolveQueueAndAutoAssign(
        tx,
        tenantId,
        brandId,
        null,
        null,
        autoProd,
      );

      const newSupportEmails = getKnownSupportEmails(recipient);
      if (origRecipient) {
        const parsedOrig = parseEmailAddress(origRecipient);
        if (parsedOrig) newSupportEmails.add(parsedOrig.toLowerCase().trim());
      }

      const cleanNewTicketCc = (payload.cc || [])
        .filter((e): e is string => typeof e === 'string' && Boolean(e.trim()))
        .map((e) => e.trim())
        .filter((e) => {
          const lower = e.toLowerCase();
          return lower !== senderEmail.toLowerCase() && !newSupportEmails.has(lower) && !isSystemRobotEmail(lower);
        });

      const created = await tx.ticket.create({
        data: {
          tenantId,
          brandId,
          number,
          sequence,
          subject: payload.subject || '(No Subject)',
          description: payload.body || '',
          priority: 'NORMAL',
          type: 'QUESTION',
          channel: 'EMAIL',
          requesterId: requester.id,
          assigneeId: routing.assigneeId,
          queueId: routing.queueId,
          teamId: routing.teamId,
          status: routing.status,
          tier: routing.tier,
          lastActivityAt: new Date(),
          customFields: {
            ...(autoOrg ? { organization: autoOrg } : {}),
            ...(autoProd ? { product: autoProd } : {}),
            ...(payload.messageId ? { emailMessageId: payload.messageId, emailReferences: [payload.messageId] } : {}),
            ...(cleanNewTicketCc.length > 0 ? { emailCc: cleanNewTicketCc } : {}),
          },
        },
        select: {
          id: true,
          number: true,
          subject: true,
          status: true,
          priority: true,
          tier: true,
          channel: true,
          createdAt: true,
          updatedAt: true,
          lastActivityAt: true,
          description: true,
        },
      });

      // Upload and record any attachments on the ticket
      let ticketAttachmentCount = 0;
      if (payload.attachments && payload.attachments.length > 0) {
        for (const att of payload.attachments) {
          const rawContent = att.content || att.data || att.base64 || (att as any).Content;
          if (!rawContent) continue;

          const filename = sanitizeFilename(att.file_name || att.fileName || att.filename || att.name || (att as any).Name || 'attachment');
          const mimeType = att.content_type || att.contentType || att.type || (att as any).ContentType || 'application/octet-stream';
          const buffer = Buffer.from(rawContent, 'base64');
          if (buffer.length === 0) continue;

          const cid = (att as any).cid || (att as any).ContentID || (att as any).content_id || (att as any).contentId;
          if (isSystemTemplateDecorativeAsset(filename, buffer, cid)) {
            continue;
          }

          const mediaId = randomUUID();
          const storageKey = buildInboundStorageKey(tenantId, mediaId, mimeType);
          const checksum = createHash('sha256').update(buffer).digest('hex');

          await this.storage.putObjectBuffer(storageKey, buffer, mimeType);

          await tx.mediaAsset.create({
            data: {
              id: mediaId,
              tenantId,
              ticketId: created.id,
              commentId: null,
              uploadedById: requester.id,
              kind: 'ATTACHMENT',
              status: 'UPLOADED',
              storageKey,
              bucket: this.storage.bucket,
              originalFilename: filename,
              mimeType,
              declaredMimeType: mimeType,
              sizeBytes: BigInt(buffer.length),
              checksumSha256: checksum,
              scanStatus: 'CLEAN',
              uploadedAt: new Date(),
            },
          });
          ticketAttachmentCount++;
        }
      }

      if (ticketAttachmentCount > 0) {
        await tx.ticket.update({
          where: { id: created.id },
          data: { attachmentCount: ticketAttachmentCount },
        });
      }

      await this.recordEvent(tx, {
        tenantId,
        ticketId: created.id,
        type: 'CREATED',
        actorId: requester.id,
        toValue: created.number,
        metadata: {
          channel: 'EMAIL',
          priority: 'NORMAL',
          attachmentCount: ticketAttachmentCount,
          ...(autoOrg ? { organization: autoOrg } : {}),
          ...(cleanNewTicketCc.length > 0 ? { cc: cleanNewTicketCc } : {}),
        },
      });

      await this.applyAutoDomainTags(tx, tenantId, created.id, requester.id);
      await this.applyAutoCategoryKeywords(tx, tenantId, created.id, created.subject, payload.body || created.description);

      // Fetch fresh ticket with all tags, customFields (org/product), and category
      const freshTicket = await tx.ticket.findUnique({
        where: { id: created.id },
        select: TICKET_LIST_SELECT,
      });

      if (this.gateway) {
        this.gateway.broadcastTicketCreated(tenantId, {
          ...(freshTicket || created),
          description: payload.body || created.description,
          requester: {
            id: requester.id,
            fullName: senderName || senderEmail.split('@')[0] || 'Customer',
            email: senderEmail,
          },
        });
      }

      const updateTimestamp =
        new Date().toLocaleString('en-US', {
          timeZone: 'Asia/Kolkata',
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        }) + ' IST';
      const updateToken = `${created.number}-received-${Date.now().toString(36)}`;
      const recipientDisplayName = senderName || senderEmail.split('@')[0] || 'Customer';

      const html = renderTicketNotificationEmail({
        title: 'Support Request Received',
        recipientName: recipientDisplayName,
        message: `We have received your support request regarding <strong>"${escapeHtml(created.subject)}"</strong>. Our team is actively reviewing it and will respond as soon as possible.`,
        ticketNumber: created.number,
        ticketSubject: created.subject,
        statusLabel: 'Received',
        statusType: 'received',
        updateTimestamp,
        subFooterNote: 'You can reply directly to this email at any time to attach further details or follow up with our team.',
        updateToken,
      });

      pendingInboundAck = {
        ticketId: created.id,
        prismaClient: this.prisma.unsafeRawClient,
        mailService: this.mailService,
        logger: this.logger,
        channel: 'EMAIL',
        message: {
          to: { email: senderEmail, name: recipientDisplayName },
          ...(cleanNewTicketCc.length > 0 ? { cc: cleanNewTicketCc } : {}),
          subject: buildTicketSubject(created.number, created.subject, true),
          text: `Hello ${recipientDisplayName},\n\nWe have received your support request regarding "${created.subject}" (Ticket #${created.number}). Our team is actively reviewing it and will get back to you shortly.\n\nYou can reply directly to this email at any time to provide additional details.\n\nBest regards,\nSupport Team`,
          html,
          tag: 'ticket.created_ack',
        },
        extraCustomFieldsOnPersist: {
          ...(autoOrg ? { organization: autoOrg } : {}),
          ...(autoProd ? { product: autoProd } : {}),
          ...(payload.messageId ? { emailMessageId: payload.messageId } : {}),
          ...(cleanNewTicketCc.length > 0 ? { emailCc: cleanNewTicketCc } : {}),
        },
        errorLogMessage: 'Failed to send ticket creation ack email',
      };

      return created;
    });

    if (pendingInboundAck) {
      sendThreadedTicketMail(pendingInboundAck);
    }

    return ticket;
  }

  /**
   * Resolves the target queue (requested or default) and runs its auto-assignment
   * routing strategy (ROUND_ROBIN, LEAST_LOADED, or MANUAL).
   */
  private async resolveQueueAndAutoAssign(
    tx: TenantTransaction,
    tenantId: string,
    brandId: string | null,
    requestedQueueId?: string | null,
    requestedAssigneeId?: string | null,
    productName?: string | null,
  ): Promise<{
    queueId: string | null;
    teamId: string | null;
    tier: SupportTier;
    assigneeId: string | null;
    status: 'NEW' | 'OPEN';
    routingStrategy?: string;
  }> {
    let resolvedQueue: { id: string; teamId: string | null; tier: SupportTier; routing: string; product: { name: string } | null } | null = null;

    if (requestedQueueId) {
      resolvedQueue = await tx.queue.findFirst({
        where: { id: requestedQueueId, tenantId, isActive: true },
        select: { id: true, teamId: true, tier: true, routing: true, product: { select: { name: true } } },
      });
    } else if (productName) {
      // 1. Check for product-specific default queue
      resolvedQueue = await tx.queue.findFirst({
        where: {
          tenantId,
          isActive: true,
          isDefault: true,
          product: { name: { equals: productName, mode: 'insensitive' } },
          ...(brandId ? { OR: [{ brandId }, { brandId: null }] } : {}),
        },
        orderBy: [{ brandId: brandId ? 'asc' : 'desc' }, { createdAt: 'desc' }],
        select: { id: true, teamId: true, tier: true, routing: true, product: { select: { name: true } } },
      });

      // 2. Check for ANY active queue specifically for this product
      if (!resolvedQueue) {
        resolvedQueue = await tx.queue.findFirst({
          where: {
            tenantId,
            isActive: true,
            product: { name: { equals: productName, mode: 'insensitive' } },
            ...(brandId ? { OR: [{ brandId }, { brandId: null }] } : {}),
          },
          orderBy: [{ brandId: brandId ? 'asc' : 'desc' }, { createdAt: 'desc' }],
          select: { id: true, teamId: true, tier: true, routing: true, product: { select: { name: true } } },
        });
      }

      // 3. Fallback to general default queue (productId: null)
      if (!resolvedQueue) {
        resolvedQueue = await tx.queue.findFirst({
          where: {
            tenantId,
            isActive: true,
            isDefault: true,
            productId: null,
            ...(brandId ? { OR: [{ brandId }, { brandId: null }] } : {}),
          },
          orderBy: [{ brandId: brandId ? 'asc' : 'desc' }, { createdAt: 'desc' }],
          select: { id: true, teamId: true, tier: true, routing: true, product: { select: { name: true } } },
        });
      }

      // 4. Fallback to any active general queue (productId: null)
      if (!resolvedQueue) {
        resolvedQueue = await tx.queue.findFirst({
          where: {
            tenantId,
            isActive: true,
            productId: null,
            ...(brandId ? { OR: [{ brandId }, { brandId: null }] } : {}),
          },
          orderBy: [{ brandId: brandId ? 'asc' : 'desc' }, { createdAt: 'desc' }],
          select: { id: true, teamId: true, tier: true, routing: true, product: { select: { name: true } } },
        });
      }
    } else {
      // General ticket (no product specified) -> Prefer general default queue (productId: null)
      resolvedQueue = await tx.queue.findFirst({
        where: {
          tenantId,
          isActive: true,
          isDefault: true,
          productId: null,
          ...(brandId ? { OR: [{ brandId }, { brandId: null }] } : {}),
        },
        orderBy: [{ brandId: brandId ? 'asc' : 'desc' }, { isDefault: 'desc' }],
        select: { id: true, teamId: true, tier: true, routing: true, product: { select: { name: true } } },
      });

      if (!resolvedQueue) {
        resolvedQueue = await tx.queue.findFirst({
          where: {
            tenantId,
            isActive: true,
            productId: null,
            ...(brandId ? { OR: [{ brandId }, { brandId: null }] } : {}),
          },
          orderBy: [{ brandId: brandId ? 'asc' : 'desc' }, { createdAt: 'desc' }],
          select: { id: true, teamId: true, tier: true, routing: true, product: { select: { name: true } } },
        });
      }
    }

    const queueId = resolvedQueue?.id ?? null;
    const teamId = resolvedQueue?.teamId ?? null;
    const tier: SupportTier = resolvedQueue?.tier ?? 'L1';
    let assigneeId: string | null = requestedAssigneeId ?? null;
    const effectiveProductName = productName || resolvedQueue?.product?.name || null;

    if (!assigneeId && resolvedQueue) {
      if (resolvedQueue.routing === 'ROUND_ROBIN') {
        assigneeId = await this.selectRoundRobinAgent(tx, tenantId, queueId, teamId, tier, effectiveProductName);
      } else if (resolvedQueue.routing === 'LEAST_LOADED') {
        assigneeId = await this.selectLeastLoadedAgent(tx, tenantId, teamId, tier, effectiveProductName);
      }
    }

    const status: 'NEW' | 'OPEN' = assigneeId ? 'OPEN' : 'NEW';

    return {
      queueId,
      teamId,
      tier,
      assigneeId,
      status,
      routingStrategy: resolvedQueue?.routing,
    };
  }

  /**
   * Picks the next agent in sequential round-robin order for the queue/product/tier.
   */
  private async selectRoundRobinAgent(
    tx: TenantTransaction,
    tenantId: string,
    queueId: string | null,
    teamId: string | null,
    tier: SupportTier | null = null,
    productName?: string | null,
  ): Promise<string | null> {
    const targetTier = tier || 'L1';
    const andFilters: Prisma.UserWhereInput[] = [
      { tenantId, kind: 'STAFF', status: 'ACTIVE', deletedAt: null },
    ];

    if (productName) {
      andFilters.push({
        OR: [
          { products: { some: { product: { name: { contains: productName, mode: 'insensitive' } } } } },
          { products: { none: {} } },
        ],
      });
    } else {
      andFilters.push({
        products: { none: {} },
      });
    }

    if (teamId) {
      andFilters.push({ teamMembers: { some: { teamId } } });
    } else {
      andFilters.push({
        OR: [
          { roles: { some: { role: { tier: targetTier } } } },
          { teamMembers: { some: { team: { tier: targetTier } } } },
        ],
      });
    }

    const candidateFilter: Prisma.UserWhereInput = { AND: andFilters };

    // Strictly select active staff who are currently online & available (isAvailable: true)
    let candidates = await tx.user.findMany({
      where: {
        ...candidateFilter,
        isAvailable: true,
      },
      select: { id: true, maxConcurrentTickets: true, lastLoginAt: true, lastSeenAt: true },
      orderBy: { id: 'asc' },
    });

    // Strictly filter to agents who are currently connected/online in the portal (WebSocket presence)
    if (this.gateway && typeof this.gateway.isUserOnline === 'function') {
      candidates = candidates.filter((c) => this.gateway.isUserOnline(c.id));
    }

    if (candidates.length === 0) return null;

    const loads = await tx.ticket.groupBy({
      by: ['assigneeId'],
      where: {
        tenantId,
        assigneeId: { in: candidates.map((candidate) => candidate.id) },
        status: { in: [...ACTIVE_STATUSES] },
        deletedAt: null,
      },
      _count: { _all: true },
    });

    const loadByAgent = new Map(loads.map((row) => [row.assigneeId, row._count._all] as const));

    // Filter to agents not exceeding concurrency cap (or fallback to candidates if all at cap)
    let eligible = candidates.filter((candidate) => {
      const load = loadByAgent.get(candidate.id) ?? 0;
      return candidate.maxConcurrentTickets === null || load < candidate.maxConcurrentTickets;
    });

    if (eligible.length === 0) {
      eligible = candidates;
    }

    if (eligible.length === 0 || !eligible[0]) return null;

    let chosenAgentId = eligible[0].id;

    if (queueId) {
      const queue = await tx.queue.findUnique({
        where: { id: queueId },
        select: { lastAssignedUserId: true },
      });

      if (queue?.lastAssignedUserId) {
        const lastIdx = eligible.findIndex((c) => c.id === queue.lastAssignedUserId);
        if (lastIdx !== -1) {
          const nextIdx = (lastIdx + 1) % eligible.length;
          const nextCandidate = eligible[nextIdx];
          if (nextCandidate) {
            chosenAgentId = nextCandidate.id;
          }
        }
      }

      await tx.queue.update({
        where: { id: queueId },
        data: { lastAssignedUserId: chosenAgentId },
      });
    }

    return chosenAgentId;
  }

  /**
   * Picks the agent with the fewest active tickets within the queue/team/tier.
   */
  private async selectLeastLoadedAgent(
    tx: TenantTransaction,
    tenantId: string,
    teamId: string | null,
    tier: SupportTier | null = null,
    productName?: string | null,
  ): Promise<string | null> {
    const targetTier = tier || 'L1';
    const andFilters: Prisma.UserWhereInput[] = [
      { tenantId, kind: 'STAFF', status: 'ACTIVE', deletedAt: null },
    ];

    if (productName) {
      andFilters.push({
        OR: [
          { products: { some: { product: { name: { contains: productName, mode: 'insensitive' } } } } },
          { products: { none: {} } },
        ],
      });
    } else {
      andFilters.push({
        products: { none: {} },
      });
    }

    if (teamId) {
      andFilters.push({ teamMembers: { some: { teamId } } });
    } else {
      andFilters.push({
        OR: [
          { roles: { some: { role: { tier: targetTier } } } },
          { teamMembers: { some: { team: { tier: targetTier } } } },
        ],
      });
    }

    const candidateFilter: Prisma.UserWhereInput = { AND: andFilters };

    // Strictly select active staff who are currently online & available (isAvailable: true)
    let candidates = await tx.user.findMany({
      where: {
        ...candidateFilter,
        isAvailable: true,
      },
      select: { id: true, maxConcurrentTickets: true, lastLoginAt: true, lastSeenAt: true },
    });

    // Strictly filter to agents who are currently connected/online in the portal (WebSocket presence)
    if (this.gateway && typeof this.gateway.isUserOnline === 'function') {
      candidates = candidates.filter((c) => this.gateway.isUserOnline(c.id));
    }

    if (candidates.length === 0) return null;

    const loads = await tx.ticket.groupBy({
      by: ['assigneeId'],
      where: {
        tenantId,
        assigneeId: { in: candidates.map((candidate) => candidate.id) },
        status: { in: [...ACTIVE_STATUSES] },
        deletedAt: null,
      },
      _count: { _all: true },
    });

    const loadByAgent = new Map(loads.map((row) => [row.assigneeId, row._count._all] as const));

    let eligible = candidates
      .map((candidate) => ({
        id: candidate.id,
        load: loadByAgent.get(candidate.id) ?? 0,
        cap: candidate.maxConcurrentTickets,
        lastLogin: (candidate.lastSeenAt || candidate.lastLoginAt || new Date(0)).getTime(),
      }))
      .filter((candidate) => candidate.cap === null || candidate.load < candidate.cap);

    if (eligible.length === 0) {
      eligible = candidates.map((candidate) => ({
        id: candidate.id,
        load: loadByAgent.get(candidate.id) ?? 0,
        cap: candidate.maxConcurrentTickets,
        lastLogin: (candidate.lastSeenAt || candidate.lastLoginAt || new Date(0)).getTime(),
      }));
    }

    eligible.sort((a, b) => a.load - b.load || b.lastLogin - a.lastLogin || a.id.localeCompare(b.id));

    return eligible[0]?.id ?? null;
  }


  /**
   * Formats a comment or message body for outbound email HTML.
   * If already rich HTML, cleans up boilerplate outer tags.
   * If plain text, escapes HTML characters and converts newlines to `<br />`
   * ensuring identical line breaks and paragraph spacing across both webmail (Gmail)
   * and MSO-based desktop clients (Microsoft Outlook).
   */
  private formatEmailBodyHtml(raw: string): string {
    return formatRichTextForEmail(raw);
  }


  private stripHtmlToPlainText(raw: string): string {
    if (!raw) return '';
    const clean = raw.replace(/&nbsp;/gi, ' ').replace(/\u00a0/g, ' ');
    if (!/<[a-z][\s\S]*>/i.test(clean)) {
      return clean.trim();
    }

    return clean
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|tr|h[1-6]|li)>/gi, '\n')
      .replace(/<\/(td|th)>/gi, '\t')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
}

export function extractEmailThreading(ticket: { customFields?: any }): {
  inReplyTo?: string;
  references?: string[];
} {
  const fields = (ticket.customFields as Record<string, any>) || {};
  const rawRefs: string[] = Array.isArray(fields.emailReferences)
    ? fields.emailReferences.filter((r: unknown) => typeof r === 'string' && (r as string).trim())
    : [];

  const inReplyTo =
    fields.lastEmailMessageId ||
    (rawRefs.length > 0 ? rawRefs[rawRefs.length - 1] : undefined) ||
    fields.emailMessageId ||
    undefined;

  const references = rawRefs.length > 0 ? rawRefs : inReplyTo ? [inReplyTo] : undefined;
  return { inReplyTo, references };
}

export function recordOutboundMessageId(
  existingCustomFields: any,
  newMessageId: string,
): Record<string, any> {
  const fields = (existingCustomFields as Record<string, any>) || {};
  const prevRefs: string[] = Array.isArray(fields.emailReferences)
    ? [...fields.emailReferences]
    : fields.emailMessageId
      ? [fields.emailMessageId]
      : [];
  if (!prevRefs.includes(newMessageId)) {
    prevRefs.push(newMessageId);
  }
  return {
    ...fields,
    lastEmailMessageId: newMessageId,
    emailReferences: prevRefs,
  };
}

const ticketMailChains = new Map<string, Promise<void>>();

/**
 * Serializes outbound ticket emails per ticketId so concurrent or back-to-back
 * emails (e.g. ack + reply + status resolved) always wait for the previous
 * email's Message-ID to be persisted and share one unbroken Gmail/RFC 5322 thread.
 */
export function enqueueTicketMailTask(ticketId: string, task: () => Promise<void>): void {
  const previous = ticketMailChains.get(ticketId) ?? Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(task)
    .finally(() => {
      if (ticketMailChains.get(ticketId) === next) {
        ticketMailChains.delete(ticketId);
      }
    });
  ticketMailChains.set(ticketId, next);
}

/**
 * Fetches the latest ticket customFields right before sending, attaches the
 * full In-Reply-To / References chain, sends via MailService, and atomically
 * re-fetches and appends the new Message-ID without overwriting concurrent updates.
 */
export function sendThreadedTicketMail(params: {
  ticketId: string;
  prismaClient: {
    ticket: {
      findUnique: (args: any) => Promise<{ customFields?: any } | null>;
      update: (args: any) => Promise<any>;
    };
  };
  mailService: MailService;
  logger: Logger;
  channel?: string;
  message: Omit<MailMessage, 'inReplyTo' | 'references'>;
  extraCustomFieldsOnPersist?: Record<string, any>;
  errorLogMessage: string;
}): void {
  enqueueTicketMailTask(params.ticketId, async () => {
    try {
      const latestBeforeSend = await params.prismaClient.ticket.findUnique({
        where: { id: params.ticketId },
        select: { customFields: true },
      });
      const { inReplyTo, references } = extractEmailThreading(latestBeforeSend ?? {});

      const sendRes = await params.mailService.sendTicketMail(
        {
          ...params.message,
          ...(inReplyTo ? { inReplyTo } : {}),
          ...(references && references.length > 0 ? { references } : {}),
        },
        params.channel,
      );

      if (sendRes?.messageId) {
        const latestAfterSend = await params.prismaClient.ticket.findUnique({
          where: { id: params.ticketId },
          select: { customFields: true },
        });
        const baseFields = params.extraCustomFieldsOnPersist
          ? {
              ...((latestAfterSend?.customFields as Record<string, any>) || {}),
              ...params.extraCustomFieldsOnPersist,
            }
          : latestAfterSend?.customFields;
        const updatedCustom = recordOutboundMessageId(baseFields, sendRes.messageId);
        await params.prismaClient.ticket
          .update({
            where: { id: params.ticketId },
            data: { customFields: updatedCustom },
          })
          .catch(() => {});
      }
    } catch (err) {
      params.logger.error({ err, ticketId: params.ticketId }, params.errorLogMessage);
    }
  });
}


export function stripHtmlToPlainText(raw: string): string {
  if (!raw) return '';
  const clean = raw.replace(/&nbsp;/gi, ' ').replace(/\u00a0/g, ' ');
  if (!/<[a-z][\s\S]*>/i.test(clean)) {
    return clean.trim();
  }

  return clean
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h[1-6]|li)>/gi, '\n')
    .replace(/<\/(td|th)>/gi, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}


/** URL-safe tag slug. Deterministic, so the same label always maps to one tag. */
function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

function parseEmailAddress(raw: string): string {
  if (typeof raw !== 'string') {
    return String(raw || '').trim().toLowerCase();
  }
  const match = raw.match(/<([^>]+)>/);
  if (match && match[1]) {
    return match[1].trim().toLowerCase();
  }
  return raw.trim().toLowerCase();
}

function parseEmailName(raw: string): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const match = raw.match(/^([^<]+)</);
  if (match && match[1]) {
    return match[1].trim().replace(/^['"]|['"]$/g, '');
  }
  return null;
}

function getKnownSupportEmails(extraEmail?: string | null): Set<string> {
  const set = new Set<string>();
  const add = (raw?: string | null) => {
    if (!raw) return;
    const parsed = parseEmailAddress(raw);
    if (parsed) set.add(parsed.toLowerCase().trim());
  };
  add(extraEmail);
  add(process.env.MAIL_FROM);
  add(process.env.TICKET_MAIL_FROM);
  add(process.env.TICKET_SMTP_USER);
  add(process.env.TICKET_SMTP2_USER);
  add(process.env.TICKET_SMTP_FROM);
  add(process.env.TICKET_SMTP2_FROM);
  return set;
}

const KNOWN_SYSTEM_ASSET_BUFFERS = [
  ABI_DESK_LOGO_BUFFER,
  STICKMAN_RESOLVED_BUFFER,
  STICKMAN_CLOSED_BUFFER,
  STICKMAN_PENDING_BUFFER,
  STICKMAN_WALKING_BUFFER,
  STICKMAN_TOWARDS_BUFFER,
];

const KNOWN_SYSTEM_ASSET_SIZES = new Set<number>(
  KNOWN_SYSTEM_ASSET_BUFFERS.map((b) => b.length),
);

const KNOWN_SYSTEM_ASSET_HASHES = new Set<string>(
  KNOWN_SYSTEM_ASSET_BUFFERS.map((b) => createHash('sha256').update(b).digest('hex')),
);

const EXACT_TEMPLATE_FILENAMES = new Set<string>([
  'abidesk-logo.png',
  'stickman-towards.gif',
  'stickman-resolved.gif',
  'stickman-closed.gif',
  'stickman-pending.gif',
  'stickman-walking.gif',
]);

function isSystemTemplateDecorativeAsset(filename: string, buffer: Buffer, cid?: string): boolean {
  if (!buffer || buffer.length === 0) return false;

  // 1. Exact binary SHA-256 checksum match
  // Performance optimization: only compute hash if buffer byte size matches one of our 6 system assets.
  // Any customer file (e.g. 500KB PDF, 2MB image) skips hashing instantly in 0 CPU cycles.
  if (KNOWN_SYSTEM_ASSET_SIZES.has(buffer.length)) {
    const hash = createHash('sha256').update(buffer).digest('hex');
    if (KNOWN_SYSTEM_ASSET_HASHES.has(hash)) {
      return true;
    }
  }

  // 2. Email template inline CID match (cid:abidesk-logo or cid:stickman-...)
  // Must have BOTH our specific template CID AND our exact template filename
  const lowerName = filename.toLowerCase().trim();
  const lowerCid = (cid || '').toLowerCase().trim().replace(/^<|>$/g, '');

  const isTemplateCid =
    lowerCid === 'abidesk-logo' ||
    (lowerCid.startsWith('stickman-') && EXACT_TEMPLATE_FILENAMES.has(`${lowerCid}.gif`));

  if (isTemplateCid && EXACT_TEMPLATE_FILENAMES.has(lowerName)) {
    return true;
  }

  return false;
}

function resolveTenantSlug(params: {
  recipient?: string;
  originalRecipient?: string;
  mailboxHash?: string;
}): string | null {
  // Priority 1: Postmark MailboxHash (Postmark extracts "+abi-health" into MailboxHash: "abi-health")
  if (params.mailboxHash && /^[a-z0-9-_]+$/i.test(params.mailboxHash.trim())) {
    return params.mailboxHash.trim().toLowerCase();
  }

  // Priority 2: OriginalRecipient header (Postmark receives the envelope RCPT TO)
  if (params.originalRecipient) {
    const origLocal = params.originalRecipient.split('@')[0];
    if (origLocal && origLocal.includes('+')) {
      const tag = origLocal.split('+')[1];
      if (tag) return tag.trim().toLowerCase();
    }
  }

  // Priority 3: Plus addressing in Recipient / To header
  if (params.recipient) {
    const localPart = params.recipient.split('@')[0];
    if (localPart && localPart.includes('+')) {
      const tag = localPart.split('+')[1];
      if (tag) return tag.trim().toLowerCase();
    }

    // Priority 4: Custom local part (e.g. abi-health@supportdomain.com)
    if (
      localPart &&
      !['support', 'tickets', 'info', 'help', 'contact', 'desk', 'service', 'inbound'].includes(
        localPart.toLowerCase(),
      )
    ) {
      return localPart.toLowerCase();
    }

    // Priority 5: Domain name fallback (e.g. support@abi-health.com -> "abi-health")
    const domainPart = params.recipient.split('@')[1];
    if (domainPart) {
      const parts = domainPart.split('.');
      const domainName = parts[0]?.toLowerCase();
      if (
        domainName &&
        !['gmail', 'yahoo', 'outlook', 'hotmail', 'postmarkapp', 'cloudmailin'].includes(domainName)
      ) {
        return domainName;
      }
    }
  }

  return null;
}

function buildInboundStorageKey(
  tenantId: string,
  mediaId: string,
  mimeType: string,
): string {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const ext = extensionForMime(mimeType);

  return `tenants/${tenantId}/attachment/${year}/${month}/${mediaId}.${ext}`;
}

function extensionForMime(mimeType: string): string {
  const map: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'application/pdf': 'pdf',
    'text/plain': 'txt',
    'text/csv': 'csv',
    'application/json': 'json',
    'application/zip': 'zip',
    'application/x-zip-compressed': 'zip',
    'application/msword': 'doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.ms-excel': 'xls',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  };
  return map[mimeType.toLowerCase()] ?? 'bin';
}

function sanitizeFilename(name: string): string {
  return name.replace(/["\r\n/\\]/g, '').slice(0, 255);
}

function isReplySubject(subject: string): boolean {
  if (!subject) return false;
  return /^\s*(re|fwd|fw|aw|sv|vs|antw)\s*:/i.test(subject);
}

export function stripSubjectPrefixes(subject: string): string {
  if (!subject) return '';
  return subject
    .replace(/^(\s*(re|fwd|fw|aw|sv|vs|antw)\s*:\s*)+/gi, '')
    .replace(/\[Ticket #[^\]]+\]\s*/gi, '')
    .replace(/^(\s*(received|resolved|closed|reopened|awaiting response|awaiting your response)\s*:\s*)+/gi, '')
    .trim();
}

export function buildTicketSubject(
  ticketNumber: string,
  originalSubject: string,
  preserveOriginalSubject = false,
): string {
  const clean = stripSubjectPrefixes(originalSubject) || 'Support Request';
  if (preserveOriginalSubject) {
    return `Re: ${clean}`;
  }
  return `Re: [Ticket #${ticketNumber}] ${clean}`;
}

export function cleanClipboardFragments(text: string | null | undefined): string {
  if (!text) return '';
  return text
    // 0. Normalize HTML non-breaking space entities and unicode non-breaking spaces
    .replace(/&nbsp;/gi, ' ')
    .replace(/\u00a0/g, ' ')
    // 1. CF_HTML header metadata (Version:1.0, StartHTML:..., EndHTML:..., StartFragment:..., EndFragment:..., SourceURL:...)
    .replace(/^(?:Version:\d+\.\d+|StartHTML:\d+|EndHTML:\d+|StartFragment:\d+|EndFragment:\d+|SourceURL:[^\r\n]*)\s*[\r\n]*/gim, '')
    // 2. Outlook / Word fragment and element comments
    .replace(/<!--\s*Start(?:Fragment|Element)\s*(?:-->|→|>)?/gi, '')
    .replace(/<!--\s*End(?:Fragment|Element)\s*(?:-->|→|>)?/gi, '')
    .replace(/<\/?(?:Start|End)(?:Fragment|Element)[^>]*>/gi, '')
    // 3. MSO / Office conditional comments: <!--[if ...]>...<![endif]-->
    .replace(/<!--\[if[^\]]*\]>[\s\S]*?<!\[endif\]-->/gi, '')
    // 4. Word XML tags like <o:p>, <w:WordDocument>
    .replace(/<\/?(?:o|w|m|v):[^>]*>/gi, '')
    // 5. Outer HTML boilerplate tags
    .replace(/<\/?(?:html|body|head|meta|link)[^>]*>/gi, '')
    .trim();
}

