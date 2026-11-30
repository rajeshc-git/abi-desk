import { type Socket } from 'socket.io-client';
import { ImageAnnotator } from '../media/annotator.js';
import { ScreenRecorder } from '../media/screen-recorder.js';
import { ScreenshotCapturer } from '../media/screenshot-capturer.js';
import { DirectUploader, type UploadResult } from '../media/uploader.js';
import { VoiceRecorder } from '../media/voice-recorder.js';
import { ConsoleCapturer } from '../telemetry/console-capturer.js';
import { collectDeviceDiagnostics } from '../telemetry/device-collector.js';
import { ErrorCapturer } from '../telemetry/error-capturer.js';
import { NetworkCapturer } from '../telemetry/network-capturer.js';
import { getWidgetStyles } from './styles.js';

export interface WidgetConfig {
  publicKey: string;
  apiUrl: string;
  userToken?: string;
  position?: 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';
  primaryColor?: string;
  accentColor?: string;
  brandName?: string;
  launcherLabel?: string;
  welcomeMessage?: string;
  privacyNotice?: string;
  screenshotEnabled?: boolean;
  annotationEnabled?: boolean;
  screenRecordingEnabled?: boolean;
  voiceRecordingEnabled?: boolean;
  attachmentsEnabled?: boolean;
  consoleCaptureEnabled?: boolean;
  networkCaptureEnabled?: boolean;
  errorCaptureEnabled?: boolean;
  liveChatEnabled?: boolean;
  widgetEnabled?: boolean;
  isAdminConsole?: boolean;
  defaultProduct?: string;
  defaultOrganization?: string;
  products?: string[];
  organizations?: string[];
}

export interface CaseRefContext {
  caseRefNumber: string;
  moduleType: 'PreAuth' | 'Claim';
  sourceCookie: string;
}

export interface GroupTenantContext {
  tenantId: string;
  sourceCookie: 'selected_mappedTenantId';
  urlType: 'Group';
}

export class WidgetUI {
  private config: WidgetConfig;
  private rootEl: HTMLElement;
  private shadow: ShadowRoot;

  private uploader: DirectUploader;
  private socket: Socket | null = null;

  private isOpen = false;
  private activeTab: 'ticket' | 'chat' | 'tickets' = 'ticket';

  private attachedMedia: UploadResult[] = [];
  private currentConversationId: string | null = null;
  private isConversationClosed = false;
  private knownChatMessageIds = new Set<string>();
  private static urlCache = new Map<string, { url: string; expiresAt: number }>();

  // Real-time Ticket Detail Polling State
  private ticketPollTimer: ReturnType<typeof setInterval> | null = null;
  private currentViewingTicketId: string | null = null;
  private lastTicketTimelineCount = 0;
  private lastTicketStatus = '';

  // Form draft persistence state (preserves inputs across screenshots, recordings, tab changes, attachments)
  private ticketDraft = {
    subject: '',
    product: '',
    organization: '',
    description: '',
    priority: 'NORMAL',
  };

  // Case Reference (PreAuth / Claims) & Group Tenant Real-time Watcher State
  private caseRefWatcherTimer: ReturnType<typeof setInterval> | null = null;
  private lastSyncedCaseKey: string | null = null;
  private lastSyncedTenantKey: string | null = null;


  // Widget OTP Verification properties
  private otpSentEmail: string | null = null;
  private otpError: string | null = null;
  private otpLoading = false;

  constructor(config: WidgetConfig) {
    this.config = {
      position: 'bottom-right',
      primaryColor: '#2563EB',
      accentColor: '#1E40AF',
      brandName: 'ABI Desk Helpdesk',
      launcherLabel: 'Support',
      widgetEnabled: true,
      isAdminConsole: false,
      ...config,
    };

    this.uploader = new DirectUploader(
      this.config.apiUrl,
      this.config.publicKey,
      this.config.userToken,
    );

    this.currentConversationId = localStorage.getItem('abi-widget-chat-conv-id');
    const savedEmail = localStorage.getItem('abi-widget-user-email');
    const savedToken = localStorage.getItem('abi-widget-user-token');
    if (savedEmail && !this.config.userToken) {
      this.uploader.setWidgetUserEmail(savedEmail);
    }
    if (savedToken && !this.config.userToken) {
      this.uploader.setWidgetUserToken(savedToken);
    }

    this.rootEl = document.createElement('div');
    this.rootEl.id = 'abi-desk-widget-container';
    this.shadow = this.rootEl.attachShadow({ mode: 'open' });

    this.mount();
  }

  private async mount() {
    document.body.appendChild(this.rootEl);
    this.setupHostNavigationListeners();
    await this.loadRemoteConfig();

    if (this.config.widgetEnabled === false && !this.config.isAdminConsole) {
      this.rootEl.remove();
      return;
    }

    this.render();
  }

  private async loadRemoteConfig() {
    try {
      const res = await fetch(
        `${this.config.apiUrl}/api/v1/auth/widget-config/${this.config.publicKey}`,
      );
      if (res.status === 403 || res.status === 401) {
        this.config.widgetEnabled = false;
        throw new Error(`Widget initialization blocked: ${res.status} (${res.statusText})`);
      }
      if (!res.ok) throw new Error('Failed to fetch widget config');
      const remote = await res.json();

      let resolvedBrand = remote.brandName || this.config.brandName;
      if (resolvedBrand === 'ABI-Health Helpdesk' || resolvedBrand === 'ABI Desk Widget') {
        resolvedBrand = 'ABI Desk Helpdesk';
      }

      this.config = {
        ...this.config,
        brandName: resolvedBrand || 'ABI Desk Helpdesk',
        primaryColor: remote.primaryColor || this.config.primaryColor,
        accentColor: remote.accentColor || this.config.accentColor,
        position: remote.launcherPosition?.toLowerCase().replace('_', '-') || this.config.position,
        launcherLabel: remote.launcherLabel || this.config.launcherLabel || 'Support',
        welcomeMessage: remote.welcomeMessage || '',
        privacyNotice: remote.privacyNotice || '',
        screenshotEnabled: remote.screenshotEnabled ?? true,
        annotationEnabled: remote.annotationEnabled ?? true,
        screenRecordingEnabled: remote.screenRecordingEnabled ?? true,
        voiceRecordingEnabled: remote.voiceRecordingEnabled ?? true,
        attachmentsEnabled: remote.attachmentsEnabled ?? true,
        consoleCaptureEnabled: remote.consoleCaptureEnabled ?? true,
        networkCaptureEnabled: remote.networkCaptureEnabled ?? true,
        errorCaptureEnabled: remote.errorCaptureEnabled ?? true,
        liveChatEnabled: remote.liveChatEnabled ?? true,
        widgetEnabled: remote.widgetEnabled ?? true,
        products: Array.isArray(remote.products) ? remote.products : (this.config.products || []),
        organizations: Array.isArray(remote.organizations) ? remote.organizations : (this.config.organizations || []),
      };
    } catch (err) {
      console.warn('⚠️ Could not load remote widget settings, using fallback.', err);
    }
  }

  private getCookie(name: string): string | null {
    if (typeof document === 'undefined') return null;
    const match = document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
    return match && match[1] ? decodeURIComponent(match[1].trim()) : null;
  }

  /**
   * Resolves whether the host page is on a PreAuth or Claims screen,
   * extracts the corresponding cookie (PreAuthClaimID or claimRefId),
   * and unifies it as the common caseRefNumber.
   */
  private resolveCaseRefNumber(): CaseRefContext | null {
    if (typeof window === 'undefined' || typeof document === 'undefined') return null;

    const hash = (window.location.hash || '').toLowerCase();

    // 1. Strict Route Check: PreAuth pages only
    if (hash.includes('/case_edit') || hash.includes('/case_details')) {
      const preAuthId = this.getCookie('PreAuthClaimID');
      if (preAuthId) {
        return {
          caseRefNumber: preAuthId,
          moduleType: 'PreAuth',
          sourceCookie: 'PreAuthClaimID',
        };
      }
    }

    // 2. Strict Route Check: Claims pages only
    if (hash.includes('/editclaim') || hash.includes('/viewclaim')) {
      const claimId = this.getCookie('claimRefId');
      if (claimId) {
        return {
          caseRefNumber: claimId,
          moduleType: 'Claim',
          sourceCookie: 'claimRefId',
        };
      }
    }

    // Any other URL / route: Strictly DO NOT auto-fetch from cookies
    return null;
  }

  /**
   * For Group URLs (path or hash containing /group), reads the
   * selected_mappedTenantId cookie so the active tenant ID is captured
   * in the ticket description and metadata. Individual URLs already carry
   * tenant identity in the URL, so no cookie lookup is performed there.
   */
  private resolveGroupTenantContext(): GroupTenantContext | null {
    if (typeof window === 'undefined' || typeof document === 'undefined') return null;

    const pathname = (window.location.pathname || '').toLowerCase();
    const hash = (window.location.hash || '').toLowerCase();
    const isGroupUrl = pathname.includes('/group') || hash.includes('/group');
    if (!isGroupUrl) return null;

    const tenantId = this.getCookie('selected_mappedTenantId');
    if (!tenantId) return null;

    return {
      tenantId,
      sourceCookie: 'selected_mappedTenantId',
      urlType: 'Group',
    };
  }

  private setupHostNavigationListeners() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    window.addEventListener('hashchange', () => this.syncCaseRefContext());
    window.addEventListener('popstate', () => this.syncCaseRefContext());
    window.addEventListener('focus', () => this.syncCaseRefContext());

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) this.syncCaseRefContext();
    });

    // Detect user clicks on the host page (like selecting claims from a list)
    document.addEventListener(
      'click',
      () => {
        setTimeout(() => this.syncCaseRefContext(), 250);
      },
      true,
    );
  }

  private startCaseRefWatcher() {
    this.stopCaseRefWatcher();
    this.syncCaseRefContext();
    // Actively check every 400ms while widget is open on ticket tab (negligible sub-millisecond cost)
    this.caseRefWatcherTimer = setInterval(() => {
      if (this.isOpen && this.activeTab === 'ticket') {
        this.syncCaseRefContext();
      }
    }, 400);
  }

  private stopCaseRefWatcher() {
    if (this.caseRefWatcherTimer) {
      clearInterval(this.caseRefWatcherTimer);
      this.caseRefWatcherTimer = null;
    }
  }

  /**
   * Dynamically synchronizes case reference badges, inputs, and placeholders in real time
   * without needing the user to minimize and maximize the widget.
   */
  private syncCaseRefContext() {
    if (!this.shadow) return;
    const caseContext = this.resolveCaseRefNumber();
    const currentKey = caseContext ? `${caseContext.moduleType}:${caseContext.caseRefNumber}` : '';

    if (currentKey !== this.lastSyncedCaseKey) {
      this.lastSyncedCaseKey = currentKey;

      const subjectBadge = this.shadow.querySelector('#abi-subject-case-badge') as HTMLElement | null;
      const subjectText = this.shadow.querySelector('#abi-subject-case-text') as HTMLElement | null;
      const descBadge = this.shadow.querySelector('#abi-desc-case-badge') as HTMLElement | null;
      const subjectInput = this.shadow.querySelector('#abi-ticket-subject') as HTMLInputElement | null;

      const caseTagRegex = /^\[(PreAuth|Claim|Case\s*Ref)[^\]]*\]\s*/i;

      if (caseContext) {
        if (subjectBadge && subjectText) {
          subjectText.textContent = `Case Ref: #${caseContext.caseRefNumber}`;
          subjectBadge.title = `${caseContext.sourceCookie}: ${caseContext.caseRefNumber}`;
          subjectBadge.style.display = 'inline-flex';
        }

        if (descBadge) {
          descBadge.textContent = `Auto-attaching Case Ref #${caseContext.caseRefNumber}`;
          descBadge.style.display = 'inline-block';
        }

        // Keep user input clean (remove any auto-inserted bracket tags so subject is not duplicated)
        if (subjectInput && caseTagRegex.test(subjectInput.value)) {
          subjectInput.value = subjectInput.value.replace(caseTagRegex, '');
          this.ticketDraft.subject = subjectInput.value;
        }
      } else {
        if (subjectBadge) subjectBadge.style.display = 'none';
        if (descBadge) descBadge.style.display = 'none';
        if (subjectInput && caseTagRegex.test(subjectInput.value)) {
          subjectInput.value = subjectInput.value.replace(caseTagRegex, '');
          this.ticketDraft.subject = subjectInput.value;
        }
      }
    }

    const tenantContext = this.resolveGroupTenantContext();
    const currentTenantKey = tenantContext ? `${tenantContext.urlType}:${tenantContext.tenantId}` : '';
    if (currentTenantKey !== this.lastSyncedTenantKey) {
      this.lastSyncedTenantKey = currentTenantKey;
      const tenantBadge = this.shadow.querySelector('#abi-desc-tenant-badge') as HTMLElement | null;
      if (tenantBadge) {
        if (tenantContext) {
          tenantBadge.textContent = `Tenant ID: ${tenantContext.tenantId}`;
          tenantBadge.title = `${tenantContext.sourceCookie}: ${tenantContext.tenantId}`;
          tenantBadge.style.display = 'inline-block';
        } else {
          tenantBadge.style.display = 'none';
        }
      }
    }
  }

  private saveTicketDraftFromDOM() {
    if (!this.shadow) return;
    const subjectEl = this.shadow.querySelector('#abi-ticket-subject') as HTMLInputElement | null;
    const descEl = this.shadow.querySelector('#abi-ticket-desc') as HTMLTextAreaElement | null;
    const priorityEl = this.shadow.querySelector('#abi-ticket-priority') as HTMLSelectElement | null;

    if (subjectEl && subjectEl.value !== undefined) this.ticketDraft.subject = subjectEl.value;
    if (descEl && descEl.value !== undefined) this.ticketDraft.description = descEl.value;
    if (priorityEl && priorityEl.value !== undefined) this.ticketDraft.priority = priorityEl.value;
  }

  private render() {
    this.saveTicketDraftFromDOM();
    const savedEmail = localStorage.getItem('abi-widget-user-email');
    const savedToken = localStorage.getItem('abi-widget-user-token');
    const isVerified = !!(savedEmail && savedToken);

    this.shadow.innerHTML = `
      <style>${getWidgetStyles(this.config.primaryColor, this.config.accentColor)}</style>

      <!-- Launcher Button -->
      <button class="abi-launcher-btn ${this.config.position}" id="abi-launcher" style="display: flex; align-items: center; gap: 8px; border-radius: 24px; padding: 10px 16px; width: auto;">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
        </svg>
        <span style="font-weight: 600; font-size: 13px; font-family: sans-serif;">${this.config.launcherLabel}</span>
      </button>

      <!-- Main Modal Panel -->
      <div class="abi-modal-panel ${this.config.position} ${this.isOpen ? 'open' : ''}" id="abi-panel">
        <div class="abi-header">
          <div class="abi-header-title">
            <svg width="20" height="20" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg" style="flex-shrink: 0;">
              <defs>
                <linearGradient id="abiRed" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stop-color="#ef4444" />
                  <stop offset="100%" stop-color="#dc2626" />
                </linearGradient>
                <linearGradient id="abiBlue" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stop-color="#3b82f6" />
                  <stop offset="100%" stop-color="#1d4ed8" />
                </linearGradient>
                <linearGradient id="abiGreen" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stop-color="#10b981" />
                  <stop offset="100%" stop-color="#047857" />
                </linearGradient>
                <linearGradient id="abiYellow" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stop-color="#f59e0b" />
                  <stop offset="100%" stop-color="#d97706" />
                </linearGradient>
              </defs>
              <rect x="4" y="6" width="18" height="18" rx="5" fill="url(#abiRed)" />
              <rect x="26" y="6" width="18" height="18" rx="5" fill="url(#abiGreen)" />
              <rect x="4" y="26" width="18" height="18" rx="5" fill="url(#abiBlue)" />
              <rect x="26" y="26" width="18" height="18" rx="5" fill="url(#abiYellow)" />
              <circle cx="24" cy="24" r="9" fill="#ffffff" />
              <path d="M19.5 24L22.5 27L28.5 21" stroke="var(--abi-primary, #2563eb)" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            ${this.config.brandName}
          </div>
          <button class="abi-header-close" id="abi-close-btn">&times;</button>
        </div>

        ${
          isVerified
            ? `
        <div class="abi-nav-tabs">
          <button class="abi-nav-tab ${this.activeTab === 'ticket' ? 'active' : ''}" data-tab="ticket">
            New Ticket
          </button>
          ${
            this.config.liveChatEnabled !== false
              ? `
          <button class="abi-nav-tab ${this.activeTab === 'chat' ? 'active' : ''}" data-tab="chat">
            Live Chat
          </button>
          `
              : ''
          }
          <button class="abi-nav-tab ${this.activeTab === 'tickets' ? 'active' : ''}" data-tab="tickets">
            My Tickets
          </button>
        </div>
        `
            : `
        <div class="abi-nav-tabs locked" style="pointer-events: none; opacity: 0.6;">
          <div style="font-size: 12px; font-weight: 600; color: var(--abi-text-muted); padding: 12px 16px; width: 100%; text-align: center; display: flex; align-items: center; justify-content: center; gap: 6px;">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="position: relative; top: -1px;">
              <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
              <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
            </svg>
            Verification Required
          </div>
        </div>
        `
        }

        <div class="abi-content" id="abi-content">
          ${this.renderTabContent()}
        </div>
      </div>

      <!-- Annotation Studio Overlay Container -->
      <div id="abi-annotation-root"></div>
    `;

    this.bindEvents();

    if (this.isOpen && isVerified) {
      if (this.activeTab === 'chat') {
        this.initChatSocket();
      } else if (this.activeTab === 'tickets') {
        if (this.currentViewingTicketId) {
          this.loadTicketDetail(this.currentViewingTicketId);
        } else {
          this.loadMyTickets();
        }
      }
    }
  }

  private renderTabContent(): string {
    const savedEmail = localStorage.getItem('abi-widget-user-email');
    const savedToken = localStorage.getItem('abi-widget-user-token');

    if (!this.config.userToken && (!savedEmail || !savedToken)) {
      return this.renderVerificationScreen();
    }

    switch (this.activeTab) {
      case 'ticket':
        return this.renderTicketForm();
      case 'chat':
        return this.renderChatView();
      case 'tickets':
        return this.renderTicketList();
    }
  }

  private renderTicketForm(): string {
    const pillsHtml = this.attachedMedia
      .map(
        (m, i) => `
        <div class="abi-media-pill">
          <span>📎 ${m.filename}</span>
          <span class="abi-pill-remove" data-index="${i}">&times;</span>
        </div>
      `,
      )
      .join('');

    const showScreenshot = this.config.screenshotEnabled !== false;
    const showScreenRecord = this.config.screenRecordingEnabled !== false;
    const showVoiceRecord = this.config.voiceRecordingEnabled !== false;
    const hasAnyMedia = showScreenshot || showScreenRecord || showVoiceRecord;

    const mediaToolbarHtml = hasAnyMedia
      ? `
        <div class="abi-media-toolbar">
          ${
            showScreenshot
              ? `
          <button type="button" class="abi-media-btn" id="abi-btn-screenshot">
            <span>📷</span>
            <span>Screenshot</span>
          </button>
          `
              : ''
          }
          ${
            showScreenRecord
              ? `
          <button type="button" class="abi-media-btn" id="abi-btn-record-screen">
            <span>🎥</span>
            <span>Screen Video</span>
          </button>
          `
              : ''
          }
          ${
            showVoiceRecord
              ? `
          <button type="button" class="abi-media-btn" id="abi-btn-record-voice">
            <span>🎙️</span>
            <span>Voice Note</span>
          </button>
          `
              : ''
          }
        </div>
    `
      : '';

    const savedEmail = localStorage.getItem('abi-widget-user-email') || '';

    const selectedOrg = this.ticketDraft.organization || this.config.defaultOrganization || '';
    const selectedProd = this.ticketDraft.product || this.config.defaultProduct || '';

    const caseContext = this.resolveCaseRefNumber();
    this.lastSyncedCaseKey = caseContext ? `${caseContext.moduleType}:${caseContext.caseRefNumber}` : '';
    const tenantContext = this.resolveGroupTenantContext();
    this.lastSyncedTenantKey = tenantContext ? `${tenantContext.urlType}:${tenantContext.tenantId}` : '';
    // Strip any auto-inserted bracket tags so the subject text box remains clean
    this.ticketDraft.subject = this.ticketDraft.subject
      .replace(/^\[(PreAuth|Claim|Case\s*Ref)[^\]]*\]\s*/i, '')
      .trim();

    return `
      <form id="abi-ticket-form">
        <div id="abi-ticket-form-error" class="abi-form-error-banner" style="display: none;"></div>
        ${
          !this.config.userToken
            ? `
        <div class="abi-form-group">
          <label class="abi-label">Your Email Address</label>
          <div style="display: flex; gap: 8px; align-items: center;">
            <input type="email" class="abi-input" id="abi-ticket-email" value="${savedEmail}" disabled style="font-size: 13px; background: var(--abi-surface-alt, #f8fafc); cursor: not-allowed; flex: 1;" />
            <button type="button" id="abi-change-email-btn" style="background: none; border: none; color: var(--abi-primary); font-size: 11px; font-weight: 600; cursor: pointer; padding: 4px 8px;">Change</button>
          </div>
        </div>
        `
            : ''
        }

        <div class="abi-form-group">
          <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px;">
            <label class="abi-label" style="margin: 0;">Subject</label>
            <span
              id="abi-subject-case-badge"
              style="display: ${caseContext ? 'inline-flex' : 'none'}; font-size: 11px; font-weight: 700; color: #1d4ed8; background: #eff6ff; border: 1px solid #bfdbfe; padding: 2px 7px; border-radius: 4px; align-items: center; gap: 4px;"
              title="${caseContext ? `${caseContext.sourceCookie}: ${caseContext.caseRefNumber}` : ''}"
            >
              <span style="display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: #2563eb;"></span>
              <span id="abi-subject-case-text">${caseContext ? `Case Ref: #${this.escapeHtml(caseContext.caseRefNumber)}` : ''}</span>
            </span>
          </div>
          <input
            type="text"
            class="abi-input"
            id="abi-ticket-subject"
            placeholder="What can we help you with? (min 3 chars)"
            value="${this.escapeHtml(this.ticketDraft.subject)}"
            required
          />
          <div class="abi-field-error" id="abi-subject-error" style="display: none;"></div>
        </div>

        <!-- Hidden inputs for organization and product -->
        <input type="hidden" id="abi-ticket-organization" value="${this.escapeHtml(selectedOrg)}" />
        <input type="hidden" id="abi-ticket-product" value="${this.escapeHtml(selectedProd)}" />

        <div class="abi-form-group">
          <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px; gap: 6px; flex-wrap: wrap;">
            <label class="abi-label" style="margin: 0;">Description</label>
            <div style="display: flex; align-items: center; gap: 4px; flex-wrap: wrap;">
              <span
                id="abi-desc-case-badge"
                style="display: ${caseContext ? 'inline-block' : 'none'}; font-size: 11px; font-weight: 600; color: #15803d; background: #f0fdf4; border: 1px solid #bbf7d0; padding: 2px 7px; border-radius: 4px;"
                title="This caseRefNumber will automatically attach to your ticket"
              >
                ${caseContext ? `Auto-attaching Case Ref #${this.escapeHtml(caseContext.caseRefNumber)}` : ''}
              </span>
              <span
                id="abi-desc-tenant-badge"
                style="display: ${tenantContext ? 'inline-block' : 'none'}; font-size: 11px; font-weight: 600; color: #0369a1; background: #f0f9ff; border: 1px solid #bae6fd; padding: 2px 7px; border-radius: 4px;"
                title="${tenantContext ? `${tenantContext.sourceCookie}: ${tenantContext.tenantId}` : ''}"
              >
                ${tenantContext ? `Tenant ID: ${this.escapeHtml(tenantContext.tenantId)}` : ''}
              </span>
            </div>
          </div>
          <textarea
            class="abi-textarea"
            id="abi-ticket-desc"
            rows="4"
            placeholder="Please describe the issue in detail... (min 5 chars)"
            required
          >${this.escapeHtml(this.ticketDraft.description)}</textarea>
          <div class="abi-field-error" id="abi-desc-error" style="display: none;"></div>
        </div>

        <div class="abi-form-group">
          <label class="abi-label">Priority</label>
          <select class="abi-select" id="abi-ticket-priority">
            <option value="NORMAL" ${this.ticketDraft.priority === 'NORMAL' ? 'selected' : ''}>Normal</option>
            <option value="LOW" ${this.ticketDraft.priority === 'LOW' ? 'selected' : ''}>Low</option>
            <option value="HIGH" ${this.ticketDraft.priority === 'HIGH' ? 'selected' : ''}>High</option>
            <option value="URGENT" ${this.ticketDraft.priority === 'URGENT' ? 'selected' : ''}>Urgent (Service Outage)</option>
          </select>
        </div>

        ${mediaToolbarHtml}

        <div class="abi-media-pills">
          ${pillsHtml}
        </div>

        <button type="submit" class="abi-btn-primary" id="abi-submit-ticket-btn">
          Submit Ticket
        </button>
      </form>
    `;
  }

  private renderChatView(): string {
    const savedEmail = localStorage.getItem('abi-widget-user-email');
    const hasToken = !!this.config.userToken;

    if (!hasToken && !savedEmail) {
      return `
        <div id="abi-chat-email-form" style="padding: 24px; display: flex; flex-direction: column; gap: 16px; height: 100%; justify-content: center; box-sizing: border-box;">
          <div style="text-align: center; margin-bottom: 8px;">
            <div style="font-size: 32px; margin-bottom: 8px;">💬</div>
            <h3 style="margin: 0 0 6px; font-size: 16px; font-weight: 600; color: var(--abi-text-main);">Live Chat Support</h3>
            <p style="margin: 0; font-size: 13px; color: var(--abi-text-muted);">Please enter your email to start chatting with support.</p>
          </div>
          <div class="abi-form-group">
            <label class="abi-label">Email Address *</label>
            <input type="email" class="abi-input" id="abi-chat-email-input" placeholder="you@example.com" required style="font-size: 13px;" />
          </div>
          <button class="abi-btn-primary" id="abi-chat-start-btn" style="font-size: 13px;">Start Chat</button>
        </div>
      `;
    }

    const emailBanner =
      !hasToken && savedEmail
        ? `
      <div style="padding: 8px 12px; border-bottom: 1px solid var(--abi-border); display: flex; align-items: center; justify-content: space-between; background: var(--abi-surface);">
        <span style="font-size: 12px; color: var(--abi-text-muted);">Chatting as: <strong>${savedEmail}</strong></span>
        <button id="abi-chat-change-email-btn" style="background: none; border: none; color: var(--abi-primary); font-size: 11px; cursor: pointer; padding: 2px 6px;">Change</button>
      </div>
    `
        : '';

    const inputBarHtml = this.isConversationClosed
      ? `
        <div class="abi-chat-input-bar" style="background: var(--abi-surface); border-top: 1px solid var(--abi-border); padding: 12px; display: flex; flex-direction: column; gap: 8px; align-items: center; box-sizing: border-box;">
          <span style="font-size: 12px; color: var(--abi-text-muted);">This conversation is closed.</span>
          <button class="abi-btn-primary" id="abi-chat-new-btn" style="font-size: 12px; padding: 6px 16px; width: auto; border-radius: 16px; cursor: pointer;">Start New Conversation</button>
        </div>
      `
      : `
        <div class="abi-chat-input-bar">
          <div class="abi-chat-input-wrapper">
            <input type="text" class="abi-chat-input-field" id="abi-chat-msg-input" placeholder="Message support..." autocomplete="off" />
            <button class="abi-chat-send-btn-round" id="abi-chat-send-btn">
              ↑
            </button>
          </div>
        </div>
      `;

    return `
      <div style="height: 100%; display: flex; flex-direction: column;">
        ${emailBanner}
        <div class="abi-chat-stream" id="abi-chat-stream">
          <div class="abi-chat-bubble-container" style="align-self: flex-start; display: flex; flex-direction: column; gap: 4px;">
            <div style="display: flex; gap: 8px; flex-direction: row; align-items: flex-end;">
              <div style="width: 24px; height: 24px; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 9px; font-weight: 700; color: #ffffff; flex-shrink: 0; box-shadow: 0 1px 3px rgba(0,0,0,0.05); background: linear-gradient(135deg, var(--abi-primary), var(--abi-primary-hover));">
                S
              </div>
              <div class="abi-chat-msg agent">
                👋 Welcome! Start a chat and our support team will respond shortly.
              </div>
            </div>
            <div class="abi-chat-msg-meta" style="align-self: flex-start; padding-left: 32px;">
              Support Agent
            </div>
          </div>
        </div>
        ${inputBarHtml}
      </div>
    `;
  }

  private renderTicketList(): string {
    return `
      <div id="abi-my-tickets-container">
        <p style="font-size: 13px; color: var(--abi-text-muted); text-align: center; margin-top: 20px;">
          Loading your tickets...
        </p>
      </div>
    `;
  }

  private async loadMyTickets() {
    this.stopTicketPolling();
    this.currentViewingTicketId = null;

    const container = this.shadow.querySelector('#abi-my-tickets-container');
    if (!container) return;

    const headers = this.getHeaders();

    try {
      const res = await fetch(
        `${this.config.apiUrl}/api/v1/tickets?pageSize=20&sortBy=createdAt&sortDir=desc`,
        {
          headers,
        },
      );

      if (!res.ok) {
        container.innerHTML = `
          <div style="text-align: center; padding: 30px 16px;">
            <div style="font-size: 28px; margin-bottom: 8px;">🔒</div>
            <p style="font-size: 13px; color: var(--abi-text-muted); margin: 0;">
              Sign in to view your tickets.
            </p>
          </div>
        `;
        return;
      }

      const data = await res.json();
      const tickets = data.tickets || data.data || data.items || data || [];

      const savedEmail = localStorage.getItem('abi-widget-user-email');
      const emailHeaderHtml =
        !this.config.userToken && savedEmail
          ? `
        <div style="padding: 8px 12px; margin-bottom: 8px; border-bottom: 1px solid var(--abi-border); display: flex; align-items: center; justify-content: space-between; background: var(--abi-surface);">
          <span style="font-size: 11px; color: var(--abi-text-muted);">Tickets for: <strong>${savedEmail}</strong></span>
          <button id="abi-tickets-change-email-btn" style="background: none; border: none; color: var(--abi-primary); font-size: 11px; cursor: pointer; padding: 2px 6px;">Change</button>
        </div>
      `
          : '';

      if (!Array.isArray(tickets) || tickets.length === 0) {
        container.innerHTML = `
          ${emailHeaderHtml}
          <div style="text-align: center; padding: 30px 16px;">
            <div style="font-size: 28px; margin-bottom: 8px;">📭</div>
            <p style="font-size: 13px; color: var(--abi-text-muted); margin: 0 0 4px;">
              No tickets yet
            </p>
            <p style="font-size: 12px; color: var(--abi-text-muted); margin: 0;">
              Submit a ticket from the <strong>New Ticket</strong> tab.
            </p>
          </div>
        `;
        this.shadow
          .querySelector('#abi-tickets-change-email-btn')
          ?.addEventListener('click', () => {
            localStorage.removeItem('abi-widget-user-email');
            this.loadMyTickets();
          });
        return;
      }

      container.innerHTML = `
        ${emailHeaderHtml}
        <div style="display: flex; flex-direction: column; gap: 8px; padding: 4px 0;">
          ${tickets
            .map((t: any) => {
              const statusColor = this.getStatusColor(t.status);
              const priorityIcon = this.getPriorityIcon(t.priority);
              const timeAgo = this.timeAgo(t.createdAt);
              return `
              <div class="abi-ticket-card" data-ticket-id="${t.id}" style="
                padding: 12px;
                border: 1px solid var(--abi-border);
                border-radius: 10px;
                cursor: pointer;
                transition: all 0.15s ease;
                background: var(--abi-bg);
              ">
                <div style="display: flex; align-items: flex-start; justify-content: space-between; gap: 8px;">
                  <div style="flex: 1; min-width: 0;">
                    <div style="font-size: 13px; font-weight: 600; color: var(--abi-text-main); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                      Ticket #${t.number}
                    </div>
                    <div style="font-size: 11px; color: var(--abi-text-muted); margin-top: 3px;">
                      ${timeAgo}
                    </div>
                  </div>
                  <div style="display: flex; align-items: center; gap: 6px; flex-shrink: 0;">
                    <span style="font-size: 11px;" title="${t.priority}">${priorityIcon}</span>
                    <span style="
                      font-size: 10px;
                      font-weight: 600;
                      padding: 2px 7px;
                      border-radius: 6px;
                      background: ${statusColor.bg};
                      color: ${statusColor.text};
                      white-space: nowrap;
                      text-transform: uppercase;
                      letter-spacing: 0.3px;
                    ">${this.formatStatus(t.status)}</span>
                  </div>
                </div>
              </div>
            `;
            })
            .join('')}
        </div>
      `;

      // Bind click events on ticket cards
      container.querySelectorAll('.abi-ticket-card').forEach((card) => {
        card.addEventListener('click', () => {
          const ticketId = card.getAttribute('data-ticket-id');
          if (ticketId) this.loadTicketDetail(ticketId);
        });
        card.addEventListener('mouseenter', () => {
          (card as HTMLElement).style.background = 'var(--abi-surface)';
          (card as HTMLElement).style.borderColor = 'var(--abi-primary)';
        });
        card.addEventListener('mouseleave', () => {
          (card as HTMLElement).style.background = 'var(--abi-bg)';
          (card as HTMLElement).style.borderColor = 'var(--abi-border)';
        });
      });

      this.shadow.querySelector('#abi-tickets-change-email-btn')?.addEventListener('click', () => {
        localStorage.removeItem('abi-widget-user-email');
        this.loadMyTickets();
      });
    } catch {
      container.innerHTML = `
        <div style="text-align: center; padding: 30px 16px;">
          <div style="font-size: 28px; margin-bottom: 8px;">⚠️</div>
          <p style="font-size: 13px; color: var(--abi-text-muted); margin: 0;">
            Could not load tickets. Please try again.
          </p>
        </div>
      `;
    }
  }

  private renderTimelineItemsHtml(timelineItems: any[]): string {
    if (timelineItems.length === 0) {
      return `<p style="font-size: 12px; color: var(--abi-text-muted); text-align: center;">No activity yet.</p>`;
    }

    return timelineItems
      .map((event: any) => {
        if (event.type !== 'COMMENT') {
          return this.renderTimelineMilestone(event);
        }

        if (event.visibility === 'INTERNAL') {
          return '';
        }

        const body = event.body || '';

        // Chat transcript comments render directly as parsed bubbles (no outer wrapper)
        if (
          body.includes('### Chat Transcript') ||
          body.includes('Chat Transcript (')
        ) {
          return `
            <div style="width: 100%; margin-bottom: 12px;">
              ${this.formatChatTranscript(body)}
            </div>
          `;
        }

        const isCustomer = event.actor?.kind === 'CUSTOMER';
        const actorName =
          event.actor?.fullName ||
          event.actorName ||
          (isCustomer ? 'You' : 'Support Agent');
        const initials = actorName.charAt(0).toUpperCase() || 'S';

        return `
          <div class="abi-chat-bubble-container" style="
            align-self: ${isCustomer ? 'flex-end' : 'flex-start'};
            display: flex;
            flex-direction: column;
            gap: 4px;
            margin-bottom: 12px;
            width: 100%;
            max-width: 90%;
            margin-${isCustomer ? 'left' : 'right'}: auto;
          ">
            <div style="
              display: flex;
              gap: 8px;
              flex-direction: ${isCustomer ? 'row-reverse' : 'row'};
              align-items: flex-end;
            ">
              <div style="
                width: 24px;
                height: 24px;
                border-radius: 50%;
                display: flex;
                align-items: center;
                justify-content: center;
                font-size: 9px;
                font-weight: 700;
                color: #ffffff;
                flex-shrink: 0;
                box-shadow: 0 1px 3px rgba(0,0,0,0.05);
                background: ${isCustomer ? 'linear-gradient(135deg, #64748b, #475569)' : 'linear-gradient(135deg, var(--abi-primary), var(--abi-primary-hover))'};
              ">
                ${initials}
              </div>
              <div class="abi-chat-msg ${isCustomer ? 'customer' : 'agent'}" style="
                border-radius: ${isCustomer ? '18px 18px 4px 18px' : '18px 18px 18px 4px'};
                max-width: 85%;
                text-align: left;
              ">
                ${this.formatCommentBody(body)}
                ${
                  event.attachments && event.attachments.length > 0
                    ? `
                  <div style="margin-top: 8px; display: flex; flex-direction: column; gap: 8px; border-top: 1px dashed ${isCustomer ? 'rgba(255,255,255,0.3)' : 'var(--abi-border)'}; padding-top: 8px; width: 100%;">
                    ${event.attachments
                      .map(
                        (att: any) => `
                      <div class="abi-media-container" data-media-id="${att.id}" data-filename="${this.escapeHtml(att.originalFilename)}" data-mime-type="${this.escapeHtml(att.mimeType)}" data-is-customer="${isCustomer ? 'true' : 'false'}" style="width: 100%;">
                        <button class="abi-attachment-btn" data-media-id="${att.id}" style="
                          display: inline-flex;
                          align-items: center;
                          gap: 6px;
                          padding: 4px 8px;
                          border: 1px solid ${isCustomer ? 'rgba(255,255,255,0.2)' : 'var(--abi-border)'};
                          border-radius: 4px;
                          background: ${isCustomer ? 'rgba(255,255,255,0.1)' : 'var(--abi-surface-alt, #f8fafc)'};
                          font-size: 11px;
                          color: ${isCustomer ? '#ffffff' : 'var(--abi-text-main)'};
                          cursor: pointer;
                          font-family: inherit;
                          width: fit-content;
                        ">
                          <span>📎</span>
                          <span style="text-decoration: underline;">${this.escapeHtml(att.originalFilename)}</span>
                        </button>
                      </div>
                    `,
                      )
                      .join('')}
                  </div>
                `
                    : ''
                }
              </div>
            </div>
            <div class="abi-chat-msg-meta" style="
              align-self: ${isCustomer ? 'flex-end' : 'flex-start'};
              padding-left: ${isCustomer ? '0' : '32px'};
              padding-right: ${isCustomer ? '32px' : '0'};
            ">
              ${this.escapeHtml(actorName)} · ${this.timeAgo(event.createdAt)}
            </div>
          </div>
        `;
      })
      .join('');
  }

  private bindAttachmentButtons(container: Element) {
    container.querySelectorAll('.abi-attachment-btn').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const mediaId = btn.getAttribute('data-media-id');
        if (!mediaId) return;
        try {
          const headers = this.getHeaders();
          const res = await fetch(`${this.config.apiUrl}/api/v1/media/${mediaId}/download`, {
            method: 'POST',
            headers,
          });
          if (!res.ok) throw new Error();
          const { url } = await res.json();
          window.open(url, '_blank');
        } catch {
          alert('Failed to download file. Please try again.');
        }
      });
    });
  }

  private bindConfirmationButtons(container: Element, ticketId: string, headers: any) {
    const confirmBtn = container.querySelector('#abi-btn-confirm-resolve');
    const reopenBtn = container.querySelector('#abi-btn-reopen-ticket');

    confirmBtn?.addEventListener('click', async () => {
      if (!confirm('Are you sure you want to mark this ticket as resolved and close it?'))
        return;
      try {
        (confirmBtn as HTMLButtonElement).textContent = 'Processing...';
        (confirmBtn as HTMLButtonElement).disabled = true;
        if (reopenBtn) (reopenBtn as HTMLButtonElement).disabled = true;

        const res = await fetch(`${this.config.apiUrl}/api/v1/tickets/${ticketId}/confirm`, {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ confirmed: true }),
        });

        if (!res.ok) throw new Error();

        // Reload ticket detail
        this.loadTicketDetail(ticketId);
      } catch {
        alert('Failed to confirm resolution. Please try again.');
        (confirmBtn as HTMLButtonElement).textContent = 'Yes, Close Ticket';
        (confirmBtn as HTMLButtonElement).disabled = false;
        if (reopenBtn) (reopenBtn as HTMLButtonElement).disabled = false;
      }
    });

    reopenBtn?.addEventListener('click', async () => {
      const comment = prompt('Please enter a reason for reopening this ticket:');
      if (comment === null) return; // User cancelled
      const trimmedComment = comment.trim();
      if (!trimmedComment) {
        alert('A comment is required to reopen the ticket.');
        return;
      }

      try {
        (reopenBtn as HTMLButtonElement).textContent = 'Reopening...';
        (reopenBtn as HTMLButtonElement).disabled = true;
        if (confirmBtn) (confirmBtn as HTMLButtonElement).disabled = true;

        const res = await fetch(`${this.config.apiUrl}/api/v1/tickets/${ticketId}/confirm`, {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ confirmed: false, comment: trimmedComment }),
        });

        if (!res.ok) throw new Error();

        // Reload ticket detail
        this.loadTicketDetail(ticketId);
      } catch {
        alert('Failed to reopen ticket. Please try again.');
        (reopenBtn as HTMLButtonElement).textContent = 'No, Reopen';
        (reopenBtn as HTMLButtonElement).disabled = false;
        if (confirmBtn) (confirmBtn as HTMLButtonElement).disabled = false;
      }
    });
  }

  private startTicketPolling(ticketId: string) {
    this.stopTicketPolling();

    this.ticketPollTimer = setInterval(async () => {
      if (
        !this.isOpen ||
        this.activeTab !== 'tickets' ||
        this.currentViewingTicketId !== ticketId
      ) {
        return;
      }

      const headers = this.getHeaders();
      try {
        const [ticketRes, timelineRes] = await Promise.all([
          fetch(`${this.config.apiUrl}/api/v1/tickets/${ticketId}`, { headers }),
          fetch(`${this.config.apiUrl}/api/v1/tickets/${ticketId}/timeline`, { headers }),
        ]);

        if (!ticketRes.ok || !timelineRes.ok) return;

        const ticket = await ticketRes.json();
        const timeline = await timelineRes.json();
        const timelineItems = Array.isArray(timeline)
          ? timeline
          : timeline.events || timeline.data || [];

        const hasStatusChanged = ticket.status !== this.lastTicketStatus;
        const hasTimelineChanged = timelineItems.length !== this.lastTicketTimelineCount;

        if (hasStatusChanged || hasTimelineChanged) {
          this.lastTicketStatus = ticket.status;
          this.lastTicketTimelineCount = timelineItems.length;

          // Update Status Badge if changed
          const statusBadge = this.shadow.querySelector('#abi-ticket-status-badge') as HTMLElement | null;
          if (statusBadge) {
            const statusColor = this.getStatusColor(ticket.status);
            statusBadge.textContent = this.formatStatus(ticket.status);
            statusBadge.style.background = statusColor.bg;
            statusBadge.style.color = statusColor.text;
          }

          // If confirmation state changed, re-render confirmation slot
          if (
            ticket.status === 'AWAITING_CUSTOMER_CONFIRMATION' ||
            hasStatusChanged
          ) {
            const slot = this.shadow.querySelector('#abi-confirmation-card-slot');
            if (slot) {
              if (ticket.status === 'AWAITING_CUSTOMER_CONFIRMATION') {
                slot.innerHTML = `
                  <div id="abi-confirmation-card" style="
                    background: #fffbeb;
                    border: 1px solid #fef3c7;
                    border-radius: 8px;
                    padding: 12px;
                    margin: 12px 0 6px 0;
                    box-shadow: 0 1px 3px rgba(0,0,0,0.05);
                  ">
                    <div style="font-size: 12px; font-weight: 700; color: #b45309; margin-bottom: 4px;">Resolution Proposed</div>
                    <div style="font-size: 11px; color: #78350f; line-height: 1.4; margin-bottom: 8px;">
                      An agent has proposed a resolution. Please confirm if this resolves your issue:
                    </div>
                    <div style="display: flex; gap: 8px;">
                      <button id="abi-btn-confirm-resolve" style="
                        background: #10b981; color: #ffffff; border: none; border-radius: 4px;
                        padding: 6px 12px; font-size: 11px; font-weight: 600; cursor: pointer;
                        font-family: inherit; transition: background 0.15s;
                      ">Yes, Close Ticket</button>
                      <button id="abi-btn-reopen-ticket" style="
                        background: #ef4444; color: #ffffff; border: none; border-radius: 4px;
                        padding: 6px 12px; font-size: 11px; font-weight: 600; cursor: pointer;
                        font-family: inherit; transition: background 0.15s;
                      ">No, Reopen</button>
                    </div>
                  </div>
                `;
                const container = this.shadow.querySelector('#abi-my-tickets-container');
                if (container) this.bindConfirmationButtons(container, ticketId, headers);
              } else {
                slot.innerHTML = '';
              }
            }
          }

          // Update Timeline Stream
          const stream = this.shadow.querySelector('#abi-ticket-timeline-stream');
          if (stream) {
            const parentScroll = stream.parentElement;
            const wasNearBottom = parentScroll
              ? parentScroll.scrollHeight - parentScroll.scrollTop <= parentScroll.clientHeight + 100
              : true;

            stream.innerHTML = this.renderTimelineItemsHtml(timelineItems);
            this.bindAttachmentButtons(stream);
            this.loadMediaPreviews(stream);

            if (wasNearBottom && parentScroll) {
              parentScroll.scrollTop = parentScroll.scrollHeight;
            }
          }
        }
      } catch {
        /* silently ignore poll errors */
      }
    }, 3000);
  }

  private stopTicketPolling() {
    if (this.ticketPollTimer) {
      clearInterval(this.ticketPollTimer);
      this.ticketPollTimer = null;
    }
  }

  private async loadTicketDetail(ticketId: string) {
    const container = this.shadow.querySelector('#abi-my-tickets-container');
    if (!container) return;

    this.stopTicketPolling();
    this.currentViewingTicketId = ticketId;

    container.innerHTML = `
      <p style="font-size: 13px; color: var(--abi-text-muted); text-align: center; margin-top: 20px;">
        Loading ticket...
      </p>
    `;

    const headers = this.getHeaders();

    try {
      const [ticketRes, timelineRes] = await Promise.all([
        fetch(`${this.config.apiUrl}/api/v1/tickets/${ticketId}`, { headers }),
        fetch(`${this.config.apiUrl}/api/v1/tickets/${ticketId}/timeline`, { headers }),
      ]);

      if (!ticketRes.ok) throw new Error('Failed to load ticket');

      const ticket = await ticketRes.json();
      const timeline = timelineRes.ok ? await timelineRes.json() : [];
      const statusColor = this.getStatusColor(ticket.status);
      const priorityIcon = this.getPriorityIcon(ticket.priority);

      const timelineItems = Array.isArray(timeline)
        ? timeline
        : timeline.events || timeline.data || [];

      this.lastTicketStatus = ticket.status;
      this.lastTicketTimelineCount = timelineItems.length;

      container.innerHTML = `
        <div style="display: flex; flex-direction: column; height: 100%;">
          <!-- Back button -->
          <button id="abi-back-to-list" style="
            background: none; border: none; cursor: pointer; padding: 6px 0; margin-bottom: 8px;
            font-size: 12px; color: var(--abi-primary); font-weight: 600; text-align: left;
            font-family: inherit;
          ">← Back to tickets</button>

          <!-- Ticket header -->
          <div style="margin-bottom: 12px;">
            <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 6px;">
              <span style="font-size: 12px;">${priorityIcon}</span>
              <span style="font-size: 15px; font-weight: 700; color: var(--abi-text-main);">Ticket #${ticket.number}</span>
              <span id="abi-ticket-status-badge" style="
                font-size: 10px; font-weight: 600; padding: 2px 7px; border-radius: 6px;
                background: ${statusColor.bg}; color: ${statusColor.text};
                text-transform: uppercase; letter-spacing: 0.3px;
                transition: background-color 0.2s, color 0.2s;
              ">${this.formatStatus(ticket.status)}</span>
            </div>

            <div id="abi-confirmation-card-slot">
              ${
                ticket.status === 'AWAITING_CUSTOMER_CONFIRMATION'
                  ? `
              <div id="abi-confirmation-card" style="
                background: #fffbeb;
                border: 1px solid #fef3c7;
                border-radius: 8px;
                padding: 12px;
                margin: 12px 0 6px 0;
                box-shadow: 0 1px 3px rgba(0,0,0,0.05);
              ">
                <div style="font-size: 12px; font-weight: 700; color: #b45309; margin-bottom: 4px;">Resolution Proposed</div>
                <div style="font-size: 11px; color: #78350f; line-height: 1.4; margin-bottom: 8px;">
                  An agent has proposed a resolution. Please confirm if this resolves your issue:
                </div>
                <div style="display: flex; gap: 8px;">
                  <button id="abi-btn-confirm-resolve" style="
                    background: #10b981; color: #ffffff; border: none; border-radius: 4px;
                    padding: 6px 12px; font-size: 11px; font-weight: 600; cursor: pointer;
                    font-family: inherit; transition: background 0.15s;
                  ">Yes, Close Ticket</button>
                  <button id="abi-btn-reopen-ticket" style="
                    background: #ef4444; color: #ffffff; border: none; border-radius: 4px;
                    padding: 6px 12px; font-size: 11px; font-weight: 600; cursor: pointer;
                    font-family: inherit; transition: background 0.15s;
                  ">No, Reopen</button>
                </div>
              </div>
              `
                  : ''
              }
            </div>

            ${
              ticket.subject && ticket.channel !== 'CHAT'
                ? `
            <div style="
              background: var(--abi-surface-alt, #f8fafc);
              border: 1px solid var(--abi-border);
              border-radius: 6px;
              padding: 8px 12px;
              margin: 10px 0 6px 0;
            ">
              <div style="font-size: 10px; text-transform: uppercase; letter-spacing: 0.5px; color: var(--abi-text-muted); font-weight: 600; margin-bottom: 2px;">Subject</div>
              <div style="font-size: 13px; font-weight: 600; color: var(--abi-text-main); line-height: 1.4;">
                ${this.escapeHtml(ticket.subject)}
              </div>
            </div>
            `
                : ''
            }

            ${
              ticket.channel !== 'CHAT' && ticket.description
                ? `
            <div style="font-size: 12px; color: var(--abi-text-muted); margin-top: 4px; line-height: 1.5;">
              ${this.formatCommentBody(ticket.description)}
            </div>
            `
                : ''
            }
            ${
              ticket.mediaAssets && ticket.mediaAssets.length > 0
                ? `
              <div style="margin-top: 8px; display: flex; flex-direction: column; gap: 8px; border-top: 1px dashed var(--abi-border); padding-top: 8px;">
                ${ticket.mediaAssets
                  .map(
                    (att: any) => `
                  <div class="abi-media-container" data-media-id="${att.id}" data-filename="${this.escapeHtml(att.originalFilename)}" data-mime-type="${this.escapeHtml(att.mimeType)}" data-is-customer="false">
                    <button class="abi-attachment-btn" data-media-id="${att.id}" style="
                      display: inline-flex;
                      align-items: center;
                      gap: 6px;
                      padding: 4px 8px;
                      border: 1px solid var(--abi-border);
                      border-radius: 4px;
                      background: var(--abi-surface-alt, #f8fafc);
                      font-size: 11px;
                      color: var(--abi-text-main);
                      cursor: pointer;
                      font-family: inherit;
                      width: fit-content;
                    ">
                      <span>📎</span>
                      <span style="text-decoration: underline;">${this.escapeHtml(att.originalFilename)}</span>
                    </button>
                  </div>
                `,
                  )
                  .join('')}
              </div>
            `
                : ''
            }
          </div>

          <!-- Timeline -->
          <div style="flex: 1; overflow-y: auto; border-top: 1px solid var(--abi-border); padding-top: 10px; display: flex; flex-direction: column;">
            <div style="font-size: 11px; font-weight: 600; color: var(--abi-text-muted); text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 12px;">
              Activity History
            </div>
            <div id="abi-ticket-timeline-stream" style="display: flex; flex-direction: column; width: 100%;">
              ${this.renderTimelineItemsHtml(timelineItems)}
            </div>
          </div>
        </div>
      `;

      this.shadow.querySelector('#abi-back-to-list')?.addEventListener('click', () => {
        this.stopTicketPolling();
        this.currentViewingTicketId = null;
        this.render();
        this.loadMyTickets();
      });

      this.bindConfirmationButtons(container, ticketId, headers);
      this.bindAttachmentButtons(container);
      this.loadMediaPreviews(container);

      // Start real-time background polling for new incoming messages & status changes
      this.startTicketPolling(ticketId);
    } catch {
      this.stopTicketPolling();
      this.currentViewingTicketId = null;
      container.innerHTML = `
        <div style="text-align: center; padding: 30px 16px;">
          <div style="font-size: 28px; margin-bottom: 8px;">⚠️</div>
          <p style="font-size: 13px; color: var(--abi-text-muted); margin: 0;">
            Could not load ticket details.
          </p>
          <button id="abi-back-to-list-err" style="
            background: none; border: none; cursor: pointer; margin-top: 8px;
            font-size: 12px; color: var(--abi-primary); font-weight: 600;
            font-family: inherit;
          ">← Back to tickets</button>
        </div>
      `;
      this.shadow.querySelector('#abi-back-to-list-err')?.addEventListener('click', () => {
        this.stopTicketPolling();
        this.currentViewingTicketId = null;
        this.render();
        this.loadMyTickets();
      });
    }
  }

  private async loadMediaPreviews(container: Element) {
    const mediaContainers = container.querySelectorAll('.abi-media-container');
    const headers = this.getHeaders();

    // Use IntersectionObserver to lazy load media attachments
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            const el = entry.target;
            observer.unobserve(el);
            this.resolveSingleMediaPreview(el, headers);
          }
        });
      },
      {
        root: container,
        rootMargin: '100px', // Load ahead of time (100px before scrolling into view)
        threshold: 0.01,
      },
    );

    mediaContainers.forEach((el) => {
      const mimeType = el.getAttribute('data-mime-type') || '';
      const isImage = mimeType.startsWith('image/');
      const isVideo = mimeType.startsWith('video/');
      const isAudio = mimeType.startsWith('audio/');

      if (isImage || isVideo || isAudio) {
        // Show animated skeleton loader while waiting to scroll into view
        const isCustomer = el.getAttribute('data-is-customer') === 'true';
        el.innerHTML = `
          <div class="abi-media-skeleton" style="
            margin-top: 4px;
            width: ${isImage ? '180px' : '220px'};
            height: ${isAudio ? '54px' : '100px'};
            border-radius: 6px;
            background: ${isCustomer ? 'rgba(255, 255, 255, 0.15)' : 'var(--abi-surface-alt, #f1f5f9)'};
            border: 1px solid ${isCustomer ? 'rgba(255, 255, 255, 0.1)' : 'var(--abi-border)'};
            display: flex;
            align-items: center;
            justify-content: center;
            color: ${isCustomer ? 'rgba(255, 255, 255, 0.4)' : 'var(--abi-text-muted)'};
            font-size: 11px;
            position: relative;
            overflow: hidden;
          ">
            <style>
              @keyframes abi-shimmer {
                0% { background-position: -200px 0; }
                100% { background-position: 200px 0; }
              }
            </style>
            <div style="
              position: absolute; top: 0; left: 0; right: 0; bottom: 0;
              background: linear-gradient(90deg, transparent, ${isCustomer ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.03)'}, transparent);
              background-size: 200px 100%;
              animation: abi-shimmer 1.5s infinite linear;
            "></div>
            <span>${isImage ? '🖼️ Loading Image...' : isVideo ? '📹 Loading Video...' : '🎙️ Loading Audio...'}</span>
          </div>
        `;
        observer.observe(el);
      }
    });
  }

  private async resolveSingleMediaPreview(el: Element, headers: any) {
    const mediaId = el.getAttribute('data-media-id');
    const mimeType = el.getAttribute('data-mime-type') || '';
    const filename = el.getAttribute('data-filename') || '';
    const isCustomer = el.getAttribute('data-is-customer') === 'true';

    if (!mediaId) return;

    const isImage = mimeType.startsWith('image/');
    const isVideo = mimeType.startsWith('video/');
    const isAudio = mimeType.startsWith('audio/');

    try {
      let url = '';
      const cached = WidgetUI.urlCache.get(mediaId);

      // Check cache validity (expires in 10 minutes)
      if (cached && cached.expiresAt > Date.now()) {
        url = cached.url;
      } else {
        const res = await fetch(`${this.config.apiUrl}/api/v1/media/${mediaId}/download`, {
          method: 'POST',
          headers,
        });
        if (!res.ok) throw new Error();
        const data = await res.json();
        url = data.url;

        // Cache the URL (expires in 9 minutes to be safe)
        WidgetUI.urlCache.set(mediaId, {
          url,
          expiresAt: Date.now() + 9 * 60 * 1000,
        });
      }

      if (isImage) {
        el.innerHTML = `
          <div style="margin-top: 4px; max-width: 100%; animation: abi-fade-in 0.2s ease;">
            <style>
              @keyframes abi-fade-in { from { opacity: 0; } to { opacity: 1; } }
            </style>
            <img src="${url}" alt="${this.escapeHtml(filename)}" style="
              max-width: 180px;
              max-height: 120px;
              border-radius: 6px;
              border: 1px solid ${isCustomer ? 'rgba(255,255,255,0.2)' : 'var(--abi-border)'};
              box-shadow: 0 2px 4px rgba(0,0,0,0.08);
              cursor: pointer;
              object-fit: cover;
              display: block;
              transition: transform 0.15s ease, box-shadow 0.15s ease;
            " class="abi-lightbox-trigger" />
            <div style="font-size: 10px; color: ${isCustomer ? 'rgba(255,255,255,0.7)' : 'var(--abi-text-muted)'}; margin-top: 4px; display: flex; align-items: center; gap: 4px;">
              <span>🖼️ ${this.escapeHtml(filename)}</span>
            </div>
          </div>
        `;

        const img = el.querySelector('.abi-lightbox-trigger') as HTMLElement;
        img.addEventListener('mouseenter', () => {
          img.style.transform = 'scale(1.02)';
          img.style.boxShadow = '0 4px 8px rgba(0,0,0,0.12)';
        });
        img.addEventListener('mouseleave', () => {
          img.style.transform = 'scale(1)';
          img.style.boxShadow = '0 2px 4px rgba(0,0,0,0.08)';
        });
        img.addEventListener('click', (e) => {
          e.stopPropagation();
          this.openLightbox(url, filename);
        });
      } else if (isVideo) {
        el.innerHTML = `
          <div style="margin-top: 4px; width: 100%; max-width: 220px; animation: abi-fade-in 0.2s ease;">
            <video src="${url}" controls style="
              width: 100%;
              max-height: 140px;
              border-radius: 6px;
              border: 1px solid ${isCustomer ? 'rgba(255,255,255,0.2)' : 'var(--abi-border)'};
              box-shadow: 0 2px 4px rgba(0,0,0,0.08);
              background: #000000;
              display: block;
            "></video>
            <div style="font-size: 10px; color: ${isCustomer ? 'rgba(255,255,255,0.7)' : 'var(--abi-text-muted)'}; margin-top: 4px;">
              <span>📹 ${this.escapeHtml(filename)}</span>
            </div>
          </div>
        `;
      } else if (isAudio) {
        el.innerHTML = `
          <div style="margin-top: 4px; width: 100%; max-width: 220px; animation: abi-fade-in 0.2s ease;">
            <audio src="${url}" controls style="
              width: 100%;
              display: block;
            "></audio>
            <div style="font-size: 10px; color: ${isCustomer ? 'rgba(255,255,255,0.7)' : 'var(--abi-text-muted)'}; margin-top: 4px;">
              <span>🎙️ ${this.escapeHtml(filename)}</span>
            </div>
          </div>
        `;
      }
    } catch (err) {
      // Error Fallback: Show original download button with retry
      el.innerHTML = `
        <div style="display: flex; flex-direction: column; gap: 4px; margin-top: 4px;">
          <button class="abi-attachment-btn" data-media-id="${mediaId}" style="
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 4px 8px;
            border: 1px solid ${isCustomer ? 'rgba(255,255,255,0.2)' : 'var(--abi-border)'};
            border-radius: 4px;
            background: ${isCustomer ? 'rgba(255,255,255,0.1)' : 'var(--abi-surface-alt, #f8fafc)'};
            font-size: 11px;
            color: ${isCustomer ? '#ffffff' : 'var(--abi-text-main)'};
            cursor: pointer;
            font-family: inherit;
            width: fit-content;
          ">
            <span>⚠️</span>
            <span style="text-decoration: underline;">Failed to load preview (Download)</span>
          </button>
          <button class="abi-preview-retry-btn" style="
            background: none; border: none; font-size: 9px; cursor: pointer; text-align: left;
            color: ${isCustomer ? 'rgba(255,255,255,0.8)' : 'var(--abi-primary)'}; padding: 2px 4px; width: fit-content;
          ">🔄 Retry loading preview</button>
        </div>
      `;

      el.querySelector('.abi-preview-retry-btn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        this.resolveSingleMediaPreview(el, headers);
      });
      el.querySelector('.abi-attachment-btn')?.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          const res = await fetch(`${this.config.apiUrl}/api/v1/media/${mediaId}/download`, {
            method: 'POST',
            headers,
          });
          const { url } = await res.json();
          window.open(url, '_blank');
        } catch {
          alert('Failed to download file.');
        }
      });
    }
  }

  private openLightbox(url: string, filename: string) {
    // If there is already an existing lightbox, remove it
    this.shadow.querySelector('#abi-lightbox-overlay')?.remove();

    const overlay = document.createElement('div');
    overlay.id = 'abi-lightbox-overlay';
    overlay.style.cssText = `
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      background: rgba(0, 0, 0, 0.85);
      z-index: 200000;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 20px;
      backdrop-filter: blur(4px);
      box-sizing: border-box;
      animation: abi-fade-in 0.2s ease;
    `;

    overlay.innerHTML = `
      <style>
        @keyframes abi-fade-in { from { opacity: 0; } to { opacity: 1; } }
        @keyframes abi-scale-in { from { transform: scale(0.95); } to { transform: scale(1); } }
      </style>
      <div style="position: absolute; top: 16px; right: 16px; display: flex; gap: 12px; z-index: 200010;">
        <a href="${url}" download="${this.escapeHtml(filename)}" target="_blank" style="
          background: rgba(255, 255, 255, 0.15);
          border: none;
          color: #ffffff;
          padding: 8px 14px;
          border-radius: 20px;
          cursor: pointer;
          font-size: 13px;
          font-weight: 600;
          text-decoration: none;
          display: flex;
          align-items: center;
          gap: 6px;
          transition: background 0.15s;
        ">
          📥 Download
        </a>
        <button id="abi-lightbox-close" style="
          background: rgba(255, 255, 255, 0.15);
          border: none;
          color: #ffffff;
          width: 34px;
          height: 34px;
          border-radius: 50%;
          cursor: pointer;
          font-size: 20px;
          font-weight: 600;
          display: flex;
          align-items: center;
          justify-content: center;
          transition: background 0.15s;
        ">&times;</button>
      </div>
      <img src="${url}" alt="${this.escapeHtml(filename)}" style="
        max-width: 100%;
        max-height: 90vh;
        object-fit: contain;
        border-radius: 8px;
        box-shadow: 0 8px 32px rgba(0,0,0,0.5);
        animation: abi-scale-in 0.2s cubic-bezier(0.16, 1, 0.3, 1);
      " />
      <div style="
        margin-top: 12px;
        color: #ffffff;
        font-size: 13px;
        font-family: sans-serif;
        text-shadow: 0 1px 2px rgba(0,0,0,0.8);
      ">${this.escapeHtml(filename)}</div>
    `;

    this.shadow.appendChild(overlay);

    const closeBtn = overlay.querySelector('#abi-lightbox-close');
    const closeOverlay = () => {
      overlay.style.opacity = '0';
      overlay.style.transition = 'opacity 0.15s ease';
      setTimeout(() => overlay.remove(), 150);
    };

    closeBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      closeOverlay();
    });
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) {
        closeOverlay();
      }
    });

    // Add keydown escape listener
    const escListener = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeOverlay();
        document.removeEventListener('keydown', escListener);
      }
    };
    document.addEventListener('keydown', escListener);
  }

  private getStatusColor(status: string): { bg: string; text: string } {
    const map: Record<string, { bg: string; text: string }> = {
      NEW: { bg: '#f1f5f9', text: '#475569' },
      TRIAGE: { bg: '#f8fafc', text: '#334155' },
      OPEN: { bg: '#eff6ff', text: '#0284c7' },
      IN_PROGRESS: { bg: '#fef3c7', text: '#92400e' },
      PENDING_CUSTOMER: { bg: '#fff7ed', text: '#c2410c' },
      ON_HOLD: { bg: '#fff1f2', text: '#be123c' },
      ESCALATED_L2: { bg: '#fdf2f8', text: '#be185d' },
      ESCALATED_L3: { bg: '#fdf4ff', text: '#a21caf' },
      IN_DEVELOPMENT: { bg: '#eef2ff', text: '#4338ca' },
      IN_DEV: { bg: '#eef2ff', text: '#4338ca' },
      IN_QA: { bg: '#f5f3ff', text: '#6d28d9' },
      PENDING_RELEASE: { bg: '#fff7ed', text: '#c2410c' },
      RELEASED: { bg: '#ecfeff', text: '#0e7490' },
      PENDING_VERIFICATION: { bg: '#f0f9ff', text: '#0369a1' },
      AWAITING_CUSTOMER_CONFIRMATION: { bg: '#eff6ff', text: '#1d4ed8' },
      RESOLVED: { bg: '#ecfdf5', text: '#047857' },
      CLOSED: { bg: '#f1f5f9', text: '#475569' },
      REOPENED: { bg: '#fff1f2', text: '#e11d48' },
      CANCELLED: { bg: '#fef2f2', text: '#dc2626' },
    };
    return map[status] || { bg: '#f1f5f9', text: '#475569' };
  }

  private renderTimelineMilestone(event: any): string {
    const type = event.type || event.eventType || event.rawType;
    const timeStr = event.createdAt
      ? `<span style="opacity: 0.6; font-size: 10px; margin-left: 4px;">• ${this.timeAgo(event.createdAt)}</span>`
      : '';

    if (type === 'CREATED' || type === 'TICKET_CREATED') {
      return `
        <div style="display: flex; align-items: center; justify-content: center; margin: 10px 0; width: 100%;">
          <div style="
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 4px 12px;
            background: var(--abi-surface, #f8fafc);
            border: 1px solid var(--abi-border, #e2e8f0);
            border-radius: 14px;
            font-size: 11px;
            font-weight: 500;
            color: var(--abi-text-muted, #64748b);
          ">
            <span>✨ Ticket created</span>
            ${timeStr}
          </div>
        </div>
      `;
    }

    if (
      type === 'STATUS_CHANGED' ||
      type === 'RESOLVED' ||
      type === 'CLOSED' ||
      type === 'REOPENED' ||
      type === 'CANCELLED'
    ) {
      const targetStatus =
        event.toValue ||
        (type === 'RESOLVED'
          ? 'RESOLVED'
          : type === 'CLOSED'
            ? 'CLOSED'
            : type === 'REOPENED'
              ? 'REOPENED'
              : type === 'CANCELLED'
                ? 'CANCELLED'
                : '');
      const formattedStatus = targetStatus ? this.formatStatus(targetStatus) : 'Updated';
      const statusColor = targetStatus
        ? this.getStatusColor(targetStatus)
        : { bg: '#f1f5f9', text: '#475569' };

      return `
        <div style="display: flex; align-items: center; justify-content: center; margin: 10px 0; width: 100%;">
          <div style="
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 4px 12px;
            background: ${statusColor.bg};
            border: 1px solid rgba(0, 0, 0, 0.06);
            border-radius: 14px;
            font-size: 11px;
            font-weight: 500;
            color: ${statusColor.text};
          ">
            <span style="width: 6px; height: 6px; border-radius: 50%; background: ${statusColor.text}; display: inline-block;"></span>
            <span>Status changed to <strong>${formattedStatus}</strong></span>
            ${timeStr}
          </div>
        </div>
      `;
    }

    if (type === 'ASSIGNED') {
      return `
        <div style="display: flex; align-items: center; justify-content: center; margin: 8px 0; width: 100%;">
          <div style="
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 3px 10px;
            background: var(--abi-surface, #f8fafc);
            border: 1px solid var(--abi-border, #e2e8f0);
            border-radius: 12px;
            font-size: 11px;
            font-weight: 500;
            color: var(--abi-text-muted, #64748b);
          ">
            <span>👤 Support agent assigned</span>
            ${timeStr}
          </div>
        </div>
      `;
    }

    if (type === 'CONFIRMATION_REQUESTED') {
      return `
        <div style="display: flex; align-items: center; justify-content: center; margin: 10px 0; width: 100%;">
          <div style="
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 4px 12px;
            background: #fffbeb;
            border: 1px solid #fef3c7;
            border-radius: 14px;
            font-size: 11px;
            font-weight: 500;
            color: #b45309;
          ">
            <span>📋 Resolution confirmation requested</span>
            ${timeStr}
          </div>
        </div>
      `;
    }

    if (type === 'CUSTOMER_CONFIRMED') {
      return `
        <div style="display: flex; align-items: center; justify-content: center; margin: 10px 0; width: 100%;">
          <div style="
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 4px 12px;
            background: #ecfdf5;
            border: 1px solid #d1fae5;
            border-radius: 14px;
            font-size: 11px;
            font-weight: 500;
            color: #047857;
          ">
            <span>✅ Resolution confirmed by you</span>
            ${timeStr}
          </div>
        </div>
      `;
    }

    if (type === 'CUSTOMER_REJECTED') {
      return `
        <div style="display: flex; align-items: center; justify-content: center; margin: 10px 0; width: 100%;">
          <div style="
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 4px 12px;
            background: #fff1f2;
            border: 1px solid #ffe4e6;
            border-radius: 14px;
            font-size: 11px;
            font-weight: 500;
            color: #e11d48;
          ">
            <span>🔄 Reopen requested by you</span>
            ${timeStr}
          </div>
        </div>
      `;
    }

    // All internal operational actions (TAG_ADDED, TAG_REMOVED, ESCALATED, DEESCALATED,
    // CATEGORY_CHANGED, TEAM_CHANGED, PRIORITY_CHANGED, SLA_*, etc.) are filtered out.
    return '';
  }

  private getPriorityIcon(priority: string): string {
    const map: Record<string, string> = {
      LOW: '🟢',
      NORMAL: '🔵',
      HIGH: '🟠',
      URGENT: '🔴',
      CRITICAL: '🔥',
    };
    return map[priority] || '⚪';
  }

  private formatStatus(status: string): string {
    const map: Record<string, string> = {
      NEW: 'New',
      TRIAGE: 'Triage',
      OPEN: 'Open',
      IN_PROGRESS: 'In Progress',
      PENDING_CUSTOMER: 'Pending Customer',
      ON_HOLD: 'On Hold',
      ESCALATED_L2: 'Escalated L2',
      ESCALATED_L3: 'Escalated L3',
      IN_DEVELOPMENT: 'In Development',
      IN_DEV: 'In Development',
      IN_QA: 'In QA',
      PENDING_RELEASE: 'Pending Release',
      RELEASED: 'Released',
      PENDING_VERIFICATION: 'Pending Verification',
      AWAITING_CUSTOMER_CONFIRMATION: 'Awaiting Confirmation',
      RESOLVED: 'Resolved',
      CLOSED: 'Closed',
      REOPENED: 'Reopened',
      CANCELLED: 'Cancelled',
    };
    return map[status] || (status || '').replace(/_/g, ' ').replace(/L(\d)/g, 'L$1');
  }

  private timeAgo(dateStr: string): string {
    const now = Date.now();
    const then = new Date(dateStr).getTime();
    const diff = Math.max(0, now - then);
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    if (days < 30) return `${days}d ago`;
    return new Date(dateStr).toLocaleDateString();
  }

  private escapeHtml(str: string): string {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  private isHtmlContent(text: string): boolean {
    if (!text || typeof text !== 'string') return false;
    const htmlTagRegex = /<\/?(?:div|p|span|br|table|tbody|thead|tfoot|tr|td|th|ul|ol|li|strong|b|em|i|u|s|strike|a|blockquote|h[1-6]|pre|code|hr|img|font|center|small|big)[\s>/]/i;
    return htmlTagRegex.test(text);
  }

  private sanitizeAndFormatHtml(rawHtml: string): string {
    if (typeof window === 'undefined' || typeof window.DOMParser === 'undefined') {
      return this.escapeHtml(rawHtml.replace(/<[^>]*>/g, '')).replace(/\n/g, '<br>');
    }

    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(rawHtml, 'text/html');

      // 1. Remove dangerous executable/structural elements
      const dangerousTags = doc.querySelectorAll(
        'script, style, link, meta, title, head, iframe, object, embed, form, input, textarea, select, button, applet, base',
      );
      dangerousTags.forEach((el) => el.remove());

      // 2. Remove HTML comments
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_COMMENT);
      const comments: Comment[] = [];
      while (walker.nextNode()) {
        comments.push(walker.currentNode as Comment);
      }
      comments.forEach((c) => c.remove());

      // 3. Clean and sanitize all elements and attributes
      const allElements = doc.body.querySelectorAll('*');
      allElements.forEach((el) => {
        // Strip all on* event handler attributes
        const attrNames = Array.from(el.attributes).map((a) => a.name);
        for (const attrName of attrNames) {
          if (attrName.toLowerCase().startsWith('on')) {
            el.removeAttribute(attrName);
          }
        }

        // Sanitize <a> tags
        if (el.tagName.toLowerCase() === 'a') {
          const href = el.getAttribute('href') || '';
          if (
            href.toLowerCase().startsWith('javascript:') ||
            href.toLowerCase().startsWith('vbscript:') ||
            (href.toLowerCase().startsWith('data:') && !href.toLowerCase().startsWith('data:image/'))
          ) {
            el.removeAttribute('href');
          } else {
            el.setAttribute('target', '_blank');
            el.setAttribute('rel', 'noopener noreferrer');
            (el as HTMLElement).style.color = 'var(--abi-primary, #3b82f6)';
            (el as HTMLElement).style.wordBreak = 'break-word';
          }
        }

        // Constrain <img> tags
        if (el.tagName.toLowerCase() === 'img') {
          const src = el.getAttribute('src') || '';
          if (
            src.toLowerCase().startsWith('javascript:') ||
            src.toLowerCase().startsWith('vbscript:')
          ) {
            el.removeAttribute('src');
          }
          (el as HTMLElement).style.maxWidth = '100%';
          (el as HTMLElement).style.height = 'auto';
          (el as HTMLElement).style.borderRadius = '4px';
          (el as HTMLElement).style.margin = '4px 0';
        }

        // Constrain <table> elements
        if (el.tagName.toLowerCase() === 'table') {
          (el as HTMLElement).style.maxWidth = '100%';
          (el as HTMLElement).style.borderCollapse = 'collapse';
          (el as HTMLElement).style.fontSize = '12px';
        }

        // Style quoted email sections nicely
        if (
          el.classList.contains('gmail_quote') ||
          el.classList.contains('gmail_attr') ||
          el.getAttribute('id') === 'gmail_quote' ||
          el.tagName.toLowerCase() === 'blockquote'
        ) {
          (el as HTMLElement).style.borderLeft = '2px solid var(--abi-border, #cbd5e1)';
          (el as HTMLElement).style.paddingLeft = '8px';
          (el as HTMLElement).style.marginLeft = '4px';
          (el as HTMLElement).style.marginRight = '0';
          (el as HTMLElement).style.opacity = '0.85';
          (el as HTMLElement).style.fontSize = '11.5px';
        }
      });

      const cleanedHtml = doc.body.innerHTML.trim();
      return (
        cleanedHtml ||
        '<span style="font-style: italic; color: var(--abi-text-muted);">No content provided.</span>'
      );
    } catch {
      return this.escapeHtml(rawHtml.replace(/<[^>]*>/g, '')).replace(/\n/g, '<br>');
    }
  }

  private formatMarkdownText(body: string): string {
    let html = this.escapeHtml(body);

    // Parse code blocks: ```\n(content)\n```
    html = html.replace(/```([\s\S]*?)```/g, (_, code) => {
      return `<pre style="
        background: var(--abi-surface-alt, #f8fafc);
        border: 1px solid var(--abi-border, #e2e8f0);
        padding: 8px 10px;
        border-radius: 6px;
        font-family: monospace;
        font-size: 11px;
        line-height: 1.5;
        margin: 8px 0;
        overflow-x: auto;
        white-space: pre-wrap;
        color: var(--abi-text-main, #334155);
      ">${code.trim()}</pre>`;
    });

    // Parse headers: ### Text
    html = html.replace(/###\s+(.+?)(\n|$)/g, (_, title) => {
      return `<h4 style="margin: 8px 0 4px; font-size: 13px; font-weight: 700; color: var(--abi-text-main);">${title}</h4>`;
    });

    // Parse bold: **Text**
    html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');

    // Parse single backticks: `code`
    html = html.replace(
      /`([^`]+)`/g,
      '<code style="background: #f1f5f9; padding: 2px 4px; border-radius: 4px; font-family: monospace; font-size: 11px;">$1</code>',
    );

    // Convert newlines (outside of <pre> blocks) to <br>
    const parts = html.split(/(<pre[\s\S]*?<\/pre>)/g);
    const processedParts = parts.map((part) => {
      if (part.startsWith('<pre')) {
        return part;
      }
      return part.replace(/\n/g, '<br>');
    });

    return processedParts.join('');
  }

  private formatCommentBody(body: string): string {
    if (!body) return '';

    // Detect chat transcript comments and render as beautiful bubbles
    if (body.includes('### Chat Transcript') || body.includes('Chat Transcript (')) {
      return this.formatChatTranscript(body);
    }

    // Detect if content is raw HTML (e.g. from incoming Email tickets)
    if (this.isHtmlContent(body)) {
      return this.sanitizeAndFormatHtml(body);
    }

    // Standard markdown / plain text formatter
    return this.formatMarkdownText(body);
  }

  /**
   * Parses a raw chat transcript markdown comment into beautiful side-by-side
   * chat bubbles, matching the live chat UX. Detects lines like:
   *   [2026-08-11T06:37:40.524Z] Rajeshchusa: hi
   */
  private formatChatTranscript(body: string): string {
    // Extract the transcript title
    const titleMatch = body.match(/###\s*Chat Transcript\s*\(([^)]*)\)/);
    const title = titleMatch && titleMatch[1] ? titleMatch[1] : 'Live Chat';

    // Extract lines from code block
    const codeBlockMatch = body.match(/```([\s\S]*?)```/);
    const rawLines =
      codeBlockMatch && codeBlockMatch[1] ? codeBlockMatch[1].trim().split('\n') : [];

    // Parse each transcript line: [timestamp] Author: message
    const messages: Array<{ time: string; author: string; text: string; isSystem: boolean }> = [];
    for (const line of rawLines) {
      const match = line.match(/^\[([^\]]+)\]\s*(.+?):\s*(.*)$/);
      if (match && match[1] && match[2]) {
        const isSystem = match[2].trim() === 'System';
        messages.push({
          time: match[1],
          author: match[2].trim(),
          text: (match[3] || '').trim(),
          isSystem,
        });
      }
    }

    if (messages.length === 0) {
      // Fallback: render as escaped text
      return this.escapeHtml(body).replace(/\n/g, '<br>');
    }

    // Determine customer name (first non-System, non-agent message author)
    // We consider the widget user as the customer
    const customerName = messages.find((m) => !m.isSystem)?.author || '';

    let html = `
      <div style="
        border: 1px solid var(--abi-border, #e2e8f0);
        border-radius: 12px;
        overflow: hidden;
        background: var(--abi-surface, #f8fafc);
      ">
        <div style="
          padding: 8px 12px;
          background: linear-gradient(135deg, var(--abi-primary), var(--abi-primary-hover));
          display: flex;
          align-items: center;
          gap: 6px;
        ">
          <span style="font-size: 13px;">💬</span>
          <span style="font-size: 11px; font-weight: 600; color: #ffffff; letter-spacing: 0.3px;">
            ${this.escapeHtml(title)}
          </span>
        </div>
        <div style="padding: 12px; display: flex; flex-direction: column; gap: 8px;">
    `;

    for (const msg of messages) {
      if (msg.isSystem) {
        html += `
          <div style="text-align: center; font-size: 10px; color: var(--abi-text-muted); padding: 4px 0;">
            ${this.escapeHtml(msg.text)}
          </div>
        `;
        continue;
      }

      const isCustomer = msg.author === customerName;
      const initials = msg.author.charAt(0).toUpperCase();
      const timeStr = this.timeAgo(msg.time);

      html += `
        <div style="
          display: flex;
          flex-direction: column;
          gap: 2px;
          align-self: ${isCustomer ? 'flex-end' : 'flex-start'};
          max-width: 85%;
        ">
          <div style="
            display: flex;
            gap: 6px;
            flex-direction: ${isCustomer ? 'row-reverse' : 'row'};
            align-items: flex-end;
          ">
            <div style="
              width: 20px;
              height: 20px;
              border-radius: 50%;
              display: flex;
              align-items: center;
              justify-content: center;
              font-size: 8px;
              font-weight: 700;
              color: #ffffff;
              flex-shrink: 0;
              background: ${isCustomer ? 'linear-gradient(135deg, #64748b, #475569)' : 'linear-gradient(135deg, var(--abi-primary), var(--abi-primary-hover))'};
            ">
              ${initials}
            </div>
            <div style="
              padding: 8px 12px;
              font-size: 12px;
              line-height: 1.4;
              border-radius: ${isCustomer ? '14px 14px 3px 14px' : '14px 14px 14px 3px'};
              ${
                isCustomer
                  ? 'background: linear-gradient(135deg, var(--abi-primary), var(--abi-primary-hover)); color: #ffffff; box-shadow: 0 2px 6px -1px rgba(37, 99, 235, 0.18);'
                  : 'background: #ffffff; border: 1px solid #f1f5f9; color: var(--abi-text-main); box-shadow: 0 2px 4px -1px rgba(0, 0, 0, 0.02);'
              }
            ">
              ${this.escapeHtml(msg.text)}
            </div>
          </div>
          <div style="
            font-size: 9px;
            color: var(--abi-text-muted);
            opacity: 0.7;
            padding-${isCustomer ? 'right' : 'left'}: 26px;
            text-align: ${isCustomer ? 'right' : 'left'};
          ">
            ${this.escapeHtml(msg.author)} · ${timeStr}
          </div>
        </div>
      `;
    }

    html += '</div></div>';
    return html;
  }

  private bindEvents() {
    const launcher = this.shadow.querySelector('#abi-launcher');
    const closeBtn = this.shadow.querySelector('#abi-close-btn');

    launcher?.addEventListener('click', () => this.toggle());
    closeBtn?.addEventListener('click', () => this.close());

    // OTP send/verify handlers
    const sendOtpBtn = this.shadow.querySelector('#abi-otp-send-btn');
    sendOtpBtn?.addEventListener('click', async () => {
      const emailInput = this.shadow.querySelector('#abi-otp-email-input') as HTMLInputElement;
      const email = emailInput?.value?.trim();
      if (!email || !email.includes('@')) {
        this.otpError = 'Please enter a valid email address.';
        this.render();
        return;
      }
      this.otpLoading = true;
      this.otpError = null;
      this.render();
      try {
        const res = await fetch(`${this.config.apiUrl}/api/v1/auth/widget/otp/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, publicKey: this.config.publicKey }),
        });
        if (!res.ok) {
          const errText = await res.text();
          let msg = 'Failed to send OTP.';
          try {
            const parsed = JSON.parse(errText);
            msg = parsed.message || msg;
          } catch {
            msg = errText || msg;
          }
          throw new Error(msg);
        }
        this.otpSentEmail = email;
      } catch (err) {
        this.otpError = err instanceof Error ? err.message : 'Failed to send OTP.';
      } finally {
        this.otpLoading = false;
        this.render();
      }
    });

    const verifyOtpBtn = this.shadow.querySelector('#abi-otp-verify-btn');
    verifyOtpBtn?.addEventListener('click', async () => {
      const digitInputs = this.shadow.querySelectorAll('.abi-otp-digit');
      let otp = '';
      digitInputs.forEach((input: any) => {
        otp += input.value.trim();
      });

      if (!otp || otp.length !== 4) {
        this.otpError = 'Please enter the 4-digit code.';
        this.render();
        return;
      }
      this.otpLoading = true;
      this.otpError = null;
      this.render();
      try {
        const res = await fetch(`${this.config.apiUrl}/api/v1/auth/widget/otp/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: this.otpSentEmail, publicKey: this.config.publicKey, otp }),
        });
        if (!res.ok) {
          const errText = await res.text();
          let msg = 'Failed to verify code.';
          try {
            const parsed = JSON.parse(errText);
            msg = parsed.message || msg;
          } catch {
            msg = errText || msg;
          }
          throw new Error(msg);
        }
        const data = await res.json();
        localStorage.setItem('abi-widget-user-email', data.email);
        localStorage.setItem('abi-widget-user-token', data.token);
        this.uploader.setWidgetUserEmail(data.email);
        this.uploader.setWidgetUserToken(data.token);
        this.otpSentEmail = null;
        this.otpError = null;
        this.activeTab = 'ticket';
      } catch (err) {
        this.otpError = err instanceof Error ? err.message : 'Invalid code.';
      } finally {
        this.otpLoading = false;
        this.render();
      }
    });

    // Wire up digit inputs behaviors (focus, input advance, backspace retreat, paste)
    const otpContainer = this.shadow.querySelector('#abi-otp-inputs-container');
    if (otpContainer) {
      const inputs = otpContainer.querySelectorAll('.abi-otp-digit');
      inputs.forEach((digitInput: any, idx) => {
        digitInput.addEventListener('focus', () => {
          digitInput.style.borderColor = 'var(--abi-primary)';
          digitInput.style.boxShadow = '0 0 0 2px rgba(37, 99, 235, 0.2)';
        });
        digitInput.addEventListener('blur', () => {
          digitInput.style.borderColor = 'var(--abi-border)';
          digitInput.style.boxShadow = 'none';
        });

        digitInput.addEventListener('input', () => {
          const val = digitInput.value;
          if (val && !/^\d$/.test(val)) {
            digitInput.value = '';
            return;
          }
          if (val) {
            const next = otpContainer.querySelector(
              `.abi-otp-digit[data-index="${idx + 1}"]`,
            ) as HTMLInputElement;
            if (next) {
              next.focus();
              next.select();
            }
          }
        });

        digitInput.addEventListener('keydown', (e: KeyboardEvent) => {
          if (e.key === 'Backspace' && !digitInput.value) {
            const prev = otpContainer.querySelector(
              `.abi-otp-digit[data-index="${idx - 1}"]`,
            ) as HTMLInputElement;
            if (prev) {
              prev.focus();
              prev.value = '';
            }
          } else if (e.key === 'Enter') {
            const verifyBtn = this.shadow.querySelector('#abi-otp-verify-btn') as HTMLButtonElement;
            verifyBtn?.click();
          }
        });

        digitInput.addEventListener('paste', (e: ClipboardEvent) => {
          e.preventDefault();
          const pastedText = e.clipboardData?.getData('text') || '';
          const digits = pastedText.replace(/\D/g, '').slice(0, 4);

          inputs.forEach((input: any, i) => {
            input.value = digits[i] || '';
          });

          const focusIdx = Math.min(digits.length, 3);
          const focusInput = otpContainer.querySelector(
            `.abi-otp-digit[data-index="${focusIdx}"]`,
          ) as HTMLInputElement;
          focusInput?.focus();
        });
      });

      // Auto-focus the first digit box
      setTimeout(() => {
        const first = otpContainer.querySelector(
          '.abi-otp-digit[data-index="0"]',
        ) as HTMLInputElement;
        first?.focus();
      }, 50);
    }

    const otpBackBtn = this.shadow.querySelector('#abi-otp-back-btn');
    otpBackBtn?.addEventListener('click', () => {
      this.otpSentEmail = null;
      this.otpError = null;
      this.render();
    });

    // Tab switching (only when verified)
    this.shadow.querySelectorAll('.abi-nav-tab').forEach((tab) => {
      tab.addEventListener('click', (e) => {
        const target = (e.currentTarget as HTMLElement).getAttribute('data-tab') as any;
        this.stopChatPolling();
        this.stopTicketPolling();
        this.currentViewingTicketId = null;
        this.activeTab = target;
        this.render();
        if (this.isOpen && this.activeTab === 'ticket') {
          this.startCaseRefWatcher();
        } else {
          this.stopCaseRefWatcher();
        }
      });
    });

    // Ticket Form Input State Tracking & Real-Time Validation
    const ticketForm = this.shadow.querySelector('#abi-ticket-form');
    if (ticketForm) {
      ticketForm.addEventListener('input', () => this.saveTicketDraftFromDOM());
      ticketForm.addEventListener('change', () => this.saveTicketDraftFromDOM());

      const subjectInput = this.shadow.querySelector('#abi-ticket-subject') as HTMLInputElement | null;
      const descInput = this.shadow.querySelector('#abi-ticket-desc') as HTMLTextAreaElement | null;
      const subjectErr = this.shadow.querySelector('#abi-subject-error') as HTMLElement | null;
      const descErr = this.shadow.querySelector('#abi-desc-error') as HTMLElement | null;
      const formErr = this.shadow.querySelector('#abi-ticket-form-error') as HTMLElement | null;

      if (subjectInput) {
        subjectInput.addEventListener('input', () => {
          const val = subjectInput.value.trim();
          if (val.length >= 3) {
            subjectInput.classList.remove('error');
            if (subjectErr) subjectErr.style.display = 'none';
          }
          if (formErr) formErr.style.display = 'none';
        });
      }

      if (descInput) {
        descInput.addEventListener('input', () => {
          const val = descInput.value.trim();
          if (val.length >= 5) {
            descInput.classList.remove('error');
            if (descErr) descErr.style.display = 'none';
          }
          if (formErr) formErr.style.display = 'none';
        });
      }
    }


    // Media action buttons in Ticket form
    this.shadow
      .querySelector('#abi-btn-screenshot')
      ?.addEventListener('click', () => this.handleScreenshot());
    this.shadow
      .querySelector('#abi-btn-record-screen')
      ?.addEventListener('click', () => this.handleScreenRecording());
    this.shadow
      .querySelector('#abi-btn-record-voice')
      ?.addEventListener('click', () => this.handleVoiceRecording());

    // Submit Ticket Form
    this.shadow
      .querySelector('#abi-ticket-form')
      ?.addEventListener('submit', (e) => this.handleSubmitTicket(e));

    // Remove attached media pill
    this.shadow.querySelectorAll('.abi-pill-remove').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const idx = Number((e.currentTarget as HTMLElement).getAttribute('data-index'));
        this.attachedMedia.splice(idx, 1);
        this.render();
      });
    });

    // Change email buttons (triggers signout)
    this.shadow
      .querySelector('#abi-change-email-btn')
      ?.addEventListener('click', () => this.handleSignOut());
    this.shadow
      .querySelector('#abi-chat-change-email-btn')
      ?.addEventListener('click', () => this.handleSignOut());
    this.shadow
      .querySelector('#abi-tickets-change-email-btn')
      ?.addEventListener('click', () => this.handleSignOut());

    // Start new conversation button on closed chats
    this.shadow.querySelector('#abi-chat-new-btn')?.addEventListener('click', () => {
      this.currentConversationId = null;
      this.isConversationClosed = false;
      localStorage.removeItem('abi-widget-chat-conv-id');
      this.render();
      this.initChatSocket();
    });
  }

  private handleSignOut() {
    localStorage.removeItem('abi-widget-user-email');
    localStorage.removeItem('abi-widget-user-token');
    localStorage.removeItem('abi-widget-chat-conv-id');
    this.uploader.setWidgetUserEmail('');
    this.uploader.setWidgetUserToken('');
    this.currentConversationId = null;
    this.isConversationClosed = false;
    this.otpSentEmail = null;
    this.otpError = null;
    this.render();
  }

  private renderVerificationScreen(): string {
    const errorHtml = this.otpError
      ? `<div style="padding: 10px 12px; background-color: #fee2e2; border-left: 3px solid #ef4444; border-radius: 6px; color: #991b1b; font-size: 12px; margin-bottom: 12px; line-height: 1.4;">${this.otpError}</div>`
      : '';

    const overlayHtml = this.otpLoading
      ? `
        <div style="
          position: absolute; top: 0; left: 0; right: 0; bottom: 0;
          background: rgba(255, 255, 255, 0.75); backdrop-filter: blur(4px); -webkit-backdrop-filter: blur(4px);
          display: flex; align-items: center; justify-content: center; z-index: 100;
          border-radius: 20px; transition: all 0.3s ease;
        ">
          <div style="display: flex; flex-direction: column; align-items: center; gap: 8px;">
            <div class="abi-spinner"></div>
            <span style="font-size: 12px; font-weight: 600; color: var(--abi-text-muted);">Please wait...</span>
          </div>
        </div>
      `
      : '';

    if (this.otpSentEmail) {
      return `
        <div style="position: relative; height: 100%; width: 100%; display: flex; flex-direction: column; justify-content: center; box-sizing: border-box;">
          ${overlayHtml}
          <div style="padding: 24px; display: flex; flex-direction: column; justify-content: center; box-sizing: border-box;">
            <div style="text-align: center; margin-bottom: 20px;">
              <div style="font-size: 36px; margin-bottom: 8px;">📧</div>
              <h3 style="margin: 0 0 6px; font-size: 16px; font-weight: 700; color: var(--abi-text-main);">Confirm Your Email</h3>
              <p style="margin: 0; font-size: 13px; color: var(--abi-text-muted); line-height: 1.4;">
                We sent a 4-digit verification code to<br><strong style="color: var(--abi-text-main); font-weight: 600;">${this.otpSentEmail}</strong>
              </p>
            </div>

            ${errorHtml}

            <div class="abi-form-group" style="margin-bottom: 24px;">
              <label class="abi-label" style="text-align: center; display: block; width: 100%; margin-bottom: 12px;">4-Digit Code</label>
              <div style="display: flex; gap: 12px; justify-content: center;" id="abi-otp-inputs-container">
                <input type="text" maxlength="1" class="abi-otp-digit" data-index="0" required autocomplete="off" style="width: 44px; height: 48px; border-radius: 8px; font-size: 20px; font-weight: 700; text-align: center; border: 1px solid var(--abi-border); outline: none; transition: border-color 0.2s, box-shadow 0.2s;" />
                <input type="text" maxlength="1" class="abi-otp-digit" data-index="1" required autocomplete="off" style="width: 44px; height: 48px; border-radius: 8px; font-size: 20px; font-weight: 700; text-align: center; border: 1px solid var(--abi-border); outline: none; transition: border-color 0.2s, box-shadow 0.2s;" />
                <input type="text" maxlength="1" class="abi-otp-digit" data-index="2" required autocomplete="off" style="width: 44px; height: 48px; border-radius: 8px; font-size: 20px; font-weight: 700; text-align: center; border: 1px solid var(--abi-border); outline: none; transition: border-color 0.2s, box-shadow 0.2s;" />
                <input type="text" maxlength="1" class="abi-otp-digit" data-index="3" required autocomplete="off" style="width: 44px; height: 48px; border-radius: 8px; font-size: 20px; font-weight: 700; text-align: center; border: 1px solid var(--abi-border); outline: none; transition: border-color 0.2s, box-shadow 0.2s;" />
              </div>
            </div>

            <button class="abi-btn-primary" id="abi-otp-verify-btn" style="font-size: 13px; font-weight: 600;">
              Verify Email
            </button>

            <div style="margin-top: 16px; text-align: center;">
              <button type="button" id="abi-otp-back-btn" style="background: none; border: none; color: var(--abi-primary); font-size: 12px; font-weight: 600; cursor: pointer; padding: 4px 8px;">
                ← Back / Change Email
              </button>
            </div>
          </div>
        </div>
      `;
    }

    return `
      <div style="position: relative; height: 100%; width: 100%; display: flex; flex-direction: column; justify-content: center; box-sizing: border-box;">
        ${overlayHtml}
        <div style="padding: 24px; display: flex; flex-direction: column; justify-content: center; box-sizing: border-box;">
          <div style="text-align: center; margin-bottom: 20px;">
            <div style="font-size: 36px; margin-bottom: 8px;">🔒</div>
            <h3 style="margin: 0 0 6px; font-size: 16px; font-weight: 700; color: var(--abi-text-main);">Verify Your Email Address</h3>
            <p style="margin: 0; font-size: 13px; color: var(--abi-text-muted); line-height: 1.4;">
              Please verify your email to unlock support tickets and live chat.
            </p>
          </div>

          ${errorHtml}

          <div class="abi-form-group" style="margin-bottom: 16px;">
            <label class="abi-label">Email Address</label>
            <input type="email" class="abi-input" id="abi-otp-email-input" placeholder="you@example.com" required style="font-size: 13px; padding: 10px;" />
          </div>

          <button class="abi-btn-primary" id="abi-otp-send-btn" style="font-size: 13px; font-weight: 600;">
            Send Verification Code
          </button>
        </div>
      </div>
    `;
  }

  private getHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'x-widget-public-key': this.config.publicKey,
    };
    if (this.config.userToken) {
      headers['authorization'] = `Bearer ${this.config.userToken}`;
    } else {
      const savedEmail = localStorage.getItem('abi-widget-user-email');
      const savedToken = localStorage.getItem('abi-widget-user-token');
      if (savedEmail) {
        headers['x-widget-user-email'] = savedEmail;
      }
      if (savedToken) {
        headers['x-widget-user-token'] = savedToken;
      }
    }
    return headers;
  }

  toggle() {
    this.isOpen = !this.isOpen;
    this.render();
    if (this.isOpen) {
      this.startCaseRefWatcher();
    } else {
      this.stopCaseRefWatcher();
    }
  }

  open() {
    this.isOpen = true;
    this.render();
    this.startCaseRefWatcher();
  }

  close() {
    this.stopChatPolling();
    this.stopTicketPolling();
    this.stopCaseRefWatcher();
    this.isOpen = false;
    this.render();
  }

  private async handleScreenshot() {
    try {
      this.saveTicketDraftFromDOM();
      this.close(); // Hide widget temporarily so it doesn't appear in screenshot
      await new Promise((r) => setTimeout(r, 200));

      const blob = await ScreenshotCapturer.captureDisplay();
      this.openAnnotationStudio(blob);
    } catch (err) {
      alert(`Screenshot failed: ${err instanceof Error ? err.message : String(err)}`);
      this.open();
    }
  }

  private openAnnotationStudio(imageBlob: Blob) {
    const overlayRoot = this.shadow.querySelector('#abi-annotation-root');
    if (!overlayRoot) return;

    overlayRoot.innerHTML = `
      <div class="abi-annotation-overlay">
        <div class="abi-annotation-bar">
          <div style="display: flex; gap: 10px; align-items: center; flex-wrap: wrap;">
            <div style="display: flex; align-items: center; gap: 6px;">
              <span style="font-size: 16px;">📸</span>
              <strong style="font-size: 13px; color: #f8fafc; letter-spacing: -0.01em;">Annotate Screenshot</strong>
            </div>

            <!-- Drawing Tools -->
            <div class="abi-annotation-tools-group">
              <button class="abi-tool-btn active" id="abi-tool-pen" title="Pen (Freehand)">✏️ Pen</button>
              <button class="abi-tool-btn" id="abi-tool-arrow" title="Arrow Pointer">↗️ Arrow</button>
              <button class="abi-tool-btn" id="abi-tool-rect" title="Rectangle Box">🔲 Box</button>
              <button class="abi-tool-btn" id="abi-tool-circle" title="Circle Highlight">⭕ Circle</button>
              <button class="abi-tool-btn" id="abi-tool-highlight" title="Highlighter">🖍️ Highlight</button>
              <button class="abi-tool-btn" id="abi-tool-blur" title="Redact / Blackout">⬛ Redact</button>
              <button class="abi-tool-btn" id="abi-tool-text" title="Text Note">🔤 Text</button>
            </div>

            <!-- Colors -->
            <div class="abi-color-swatches" title="Annotation Color">
              <button class="abi-color-swatch active" data-color="#ef4444" style="background: #ef4444;" title="Red"></button>
              <button class="abi-color-swatch" data-color="#f59e0b" style="background: #f59e0b;" title="Amber"></button>
              <button class="abi-color-swatch" data-color="#10b981" style="background: #10b981;" title="Green"></button>
              <button class="abi-color-swatch" data-color="#3b82f6" style="background: #3b82f6;" title="Blue"></button>
              <button class="abi-color-swatch" data-color="#8b5cf6" style="background: #8b5cf6;" title="Purple"></button>
              <button class="abi-color-swatch" data-color="#ffffff" style="background: #ffffff;" title="White"></button>
            </div>

            <!-- Stroke Width -->
            <div class="abi-annotation-tools-group">
              <button class="abi-tool-btn" id="abi-stroke-2" style="padding: 4px 8px; font-size: 11px;">Thin</button>
              <button class="abi-tool-btn active" id="abi-stroke-4" style="padding: 4px 8px; font-size: 11px;">Med</button>
              <button class="abi-tool-btn" id="abi-stroke-8" style="padding: 4px 8px; font-size: 11px;">Thick</button>
            </div>

            <!-- History Actions -->
            <div class="abi-annotation-tools-group">
              <button class="abi-tool-btn" id="abi-tool-undo" title="Undo Last Shape">↩️ Undo</button>
              <button class="abi-tool-btn" id="abi-tool-clear" title="Clear All Annotations">🗑️ Clear</button>
            </div>
          </div>

          <!-- Actions -->
          <div style="display: flex; gap: 8px; align-items: center;">
            <button id="abi-annot-cancel" style="padding: 7px 14px; background: rgba(255, 255, 255, 0.1); color: #cbd5e1; border: 1px solid rgba(255, 255, 255, 0.15); border-radius: 8px; font-size: 12px; font-weight: 600; cursor: pointer; transition: all 0.15s;">Cancel</button>
            <button id="abi-annot-save" style="padding: 7px 18px; background: var(--abi-primary, #2563eb); color: white; border: none; border-radius: 8px; font-size: 12px; font-weight: 600; cursor: pointer; box-shadow: 0 4px 12px rgba(37, 99, 235, 0.35); transition: all 0.15s; display: flex; align-items: center; gap: 6px;">
              <span>✓</span>
              <span>Attach</span>
            </button>
          </div>
        </div>

        <div class="abi-canvas-container">
          <canvas id="abi-annotation-canvas"></canvas>
        </div>
      </div>
    `;

    const canvas = overlayRoot.querySelector('#abi-annotation-canvas') as HTMLCanvasElement;
    const annotator = new ImageAnnotator(canvas);
    annotator.loadImage(imageBlob);

    const toolBtns = overlayRoot.querySelectorAll<HTMLButtonElement>('.abi-annotation-tools-group .abi-tool-btn');
    const setActiveToolBtn = (activeId: string) => {
      toolBtns.forEach((btn) => {
        if (btn.id === activeId) btn.classList.add('active');
        else if (['abi-tool-pen', 'abi-tool-arrow', 'abi-tool-rect', 'abi-tool-circle', 'abi-tool-highlight', 'abi-tool-blur', 'abi-tool-text'].includes(btn.id)) {
          btn.classList.remove('active');
        }
      });
    };

    overlayRoot.querySelector('#abi-tool-pen')?.addEventListener('click', () => {
      annotator.setTool('PEN');
      setActiveToolBtn('abi-tool-pen');
    });
    overlayRoot.querySelector('#abi-tool-arrow')?.addEventListener('click', () => {
      annotator.setTool('ARROW');
      setActiveToolBtn('abi-tool-arrow');
    });
    overlayRoot.querySelector('#abi-tool-rect')?.addEventListener('click', () => {
      annotator.setTool('RECTANGLE');
      setActiveToolBtn('abi-tool-rect');
    });
    overlayRoot.querySelector('#abi-tool-circle')?.addEventListener('click', () => {
      annotator.setTool('CIRCLE');
      setActiveToolBtn('abi-tool-circle');
    });
    overlayRoot.querySelector('#abi-tool-highlight')?.addEventListener('click', () => {
      annotator.setTool('HIGHLIGHT');
      setActiveToolBtn('abi-tool-highlight');
    });
    overlayRoot.querySelector('#abi-tool-blur')?.addEventListener('click', () => {
      annotator.setTool('BLUR');
      setActiveToolBtn('abi-tool-blur');
    });
    overlayRoot.querySelector('#abi-tool-text')?.addEventListener('click', () => {
      annotator.setTool('TEXT');
      setActiveToolBtn('abi-tool-text');
    });

    // Colors
    const colorSwatches = overlayRoot.querySelectorAll<HTMLButtonElement>('.abi-color-swatch');
    colorSwatches.forEach((swatch) => {
      swatch.addEventListener('click', () => {
        const color = swatch.getAttribute('data-color') || '#ef4444';
        annotator.setColor(color);
        colorSwatches.forEach((s) => s.classList.remove('active'));
        swatch.classList.add('active');
      });
    });

    // Stroke width
    const strokeBtns = [
      { id: '#abi-stroke-2', width: 2 },
      { id: '#abi-stroke-4', width: 4 },
      { id: '#abi-stroke-8', width: 8 },
    ];
    strokeBtns.forEach(({ id, width }) => {
      overlayRoot.querySelector(id)?.addEventListener('click', (e) => {
        annotator.setStrokeWidth(width);
        strokeBtns.forEach((item) => overlayRoot.querySelector(item.id)?.classList.remove('active'));
        (e.currentTarget as HTMLElement).classList.add('active');
      });
    });

    // Undo & Clear
    overlayRoot.querySelector('#abi-tool-undo')?.addEventListener('click', () => annotator.undo());
    overlayRoot.querySelector('#abi-tool-clear')?.addEventListener('click', () => annotator.clear());

    // Cancel
    overlayRoot.querySelector('#abi-annot-cancel')?.addEventListener('click', () => {
      overlayRoot.innerHTML = '';
      this.open();
    });

    // Save & Attach
    overlayRoot.querySelector('#abi-annot-save')?.addEventListener('click', async () => {
      const saveBtn = overlayRoot.querySelector('#abi-annot-save') as HTMLButtonElement;
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.textContent = 'Attaching...';
      }
      try {
        const finalBlob = await annotator.exportBlob();
        overlayRoot.innerHTML = '';
        this.open();

        const result = await this.uploader.uploadBlob(finalBlob, 'screenshot.png', 'SCREENSHOT');
        this.attachedMedia.push(result);
        this.render();
      } catch (err) {
        alert(`Failed to attach screenshot: ${err instanceof Error ? err.message : String(err)}`);
        overlayRoot.innerHTML = '';
        this.open();
      }
    });
  }

  private async handleScreenRecording() {
    const recorder = new ScreenRecorder();
    try {
      this.saveTicketDraftFromDOM();
      this.close();

      await recorder.start((seconds) => {
        const timerEl = this.shadow.querySelector('#abi-rec-timer');
        if (timerEl) {
          const mins = Math.floor(seconds / 60)
            .toString()
            .padStart(2, '0');
          const secs = (seconds % 60).toString().padStart(2, '0');
          timerEl.textContent = `${mins}:${secs}`;
        }
      });

      // Show non-blocking recording overlay inside the widget
      this.isOpen = true;
      this.render();
      const content = this.shadow.querySelector('#abi-content');
      if (content) {
        content.innerHTML = `
          <div style="display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100%; gap: 16px; padding: 20px;">
            <div style="display: flex; align-items: center; gap: 8px;">
              <span style="display: inline-block; width: 12px; height: 12px; border-radius: 50%; background: #ef4444; animation: abi-pulse 1s ease-in-out infinite;"></span>
              <span style="font-size: 14px; font-weight: 700; color: var(--abi-text-main);">Recording Screen</span>
            </div>
            <div id="abi-rec-timer" style="font-size: 32px; font-weight: 700; font-family: monospace; color: var(--abi-primary);">00:00</div>
            <p style="font-size: 12px; color: var(--abi-text-muted); text-align: center; margin: 0;">
              Your screen is being recorded.<br>Click <strong>Stop</strong> when finished.
            </p>
            <button id="abi-stop-rec-btn" style="
              padding: 10px 32px; background: #ef4444; color: white; border: none;
              border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer;
              font-family: inherit; transition: background 0.15s;
            ">⏹ Stop Recording</button>
          </div>
          <style>
            @keyframes abi-pulse {
              0%, 100% { opacity: 1; }
              50% { opacity: 0.3; }
            }
          </style>
        `;

        this.shadow.querySelector('#abi-stop-rec-btn')?.addEventListener('click', async () => {
          const stopBtn = this.shadow.querySelector('#abi-stop-rec-btn') as HTMLButtonElement;
          if (stopBtn) {
            stopBtn.disabled = true;
            stopBtn.textContent = 'Processing...';
          }

          try {
            const { blob } = await recorder.stop();
            const result = await this.uploader.uploadBlob(
              blob,
              'screen-recording.webm',
              'SCREEN_RECORDING',
            );
            this.attachedMedia.push(result);
          } catch (uploadErr) {
            alert(
              `Upload failed: ${uploadErr instanceof Error ? uploadErr.message : String(uploadErr)}`,
            );
          }
          this.activeTab = 'ticket';
          this.render();
        });
      }
    } catch (err) {
      alert(`Recording error: ${err instanceof Error ? err.message : String(err)}`);
      this.open();
    }
  }

  private async handleVoiceRecording() {
    const recorder = new VoiceRecorder();
    try {
      this.saveTicketDraftFromDOM();
      await recorder.start();

      // Show non-blocking voice recording overlay
      const content = this.shadow.querySelector('#abi-content');
      if (content) {
        const startTime = Date.now();
        content.innerHTML = `
          <div style="display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100%; gap: 16px; padding: 20px;">
            <div style="display: flex; align-items: center; gap: 8px;">
              <span style="display: inline-block; width: 12px; height: 12px; border-radius: 50%; background: #ef4444; animation: abi-pulse 1s ease-in-out infinite;"></span>
              <span style="font-size: 14px; font-weight: 700; color: var(--abi-text-main);">Recording Voice</span>
            </div>
            <div id="abi-voice-timer" style="font-size: 32px; font-weight: 700; font-family: monospace; color: var(--abi-primary);">00:00</div>
            <p style="font-size: 12px; color: var(--abi-text-muted); text-align: center; margin: 0;">
              Speak into your microphone.<br>Click <strong>Stop</strong> when finished.
            </p>
            <button id="abi-stop-voice-btn" style="
              padding: 10px 32px; background: #ef4444; color: white; border: none;
              border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer;
              font-family: inherit;
            ">⏹ Stop Recording</button>
          </div>
          <style>
            @keyframes abi-pulse {
              0%, 100% { opacity: 1; }
              50% { opacity: 0.3; }
            }
          </style>
        `;

        const voiceTimer = setInterval(() => {
          const elapsed = Math.floor((Date.now() - startTime) / 1000);
          const timerEl = this.shadow.querySelector('#abi-voice-timer');
          if (timerEl) {
            const mins = Math.floor(elapsed / 60)
              .toString()
              .padStart(2, '0');
            const secs = (elapsed % 60).toString().padStart(2, '0');
            timerEl.textContent = `${mins}:${secs}`;
          }
        }, 1000);

        this.shadow.querySelector('#abi-stop-voice-btn')?.addEventListener('click', async () => {
          clearInterval(voiceTimer);
          const stopBtn = this.shadow.querySelector('#abi-stop-voice-btn') as HTMLButtonElement;
          if (stopBtn) {
            stopBtn.disabled = true;
            stopBtn.textContent = 'Processing...';
          }

          try {
            const { blob } = await recorder.stop();
            const result = await this.uploader.uploadBlob(
              blob,
              'voice-note.webm',
              'VOICE_RECORDING',
            );
            this.attachedMedia.push(result);
          } catch (uploadErr) {
            alert(
              `Upload failed: ${uploadErr instanceof Error ? uploadErr.message : String(uploadErr)}`,
            );
          }
          this.activeTab = 'ticket';
          this.render();
        });
      }
    } catch (err) {
      alert(`Voice recording error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async handleSubmitTicket(e: Event) {
    e.preventDefault();

    const subjectInput = this.shadow.querySelector('#abi-ticket-subject') as HTMLInputElement;
    const productSelect = this.shadow.querySelector('#abi-ticket-product') as HTMLSelectElement | HTMLInputElement;
    const orgInput = this.shadow.querySelector('#abi-ticket-organization') as HTMLSelectElement | HTMLInputElement;
    const descInput = this.shadow.querySelector('#abi-ticket-desc') as HTMLTextAreaElement;
    const prioritySelect = this.shadow.querySelector('#abi-ticket-priority') as HTMLSelectElement;
    const submitBtn = this.shadow.querySelector('#abi-submit-ticket-btn') as HTMLButtonElement;

    // Capture values IMMEDIATELY before any async work or DOM changes
    const subjectValue = subjectInput?.value || '';
    const productValue = productSelect?.value || '';
    const orgValue = orgInput?.value || '';
    const descValue = descInput?.value || '';
    const priorityValue = prioritySelect?.value || 'NORMAL';

    let emailValue = '';
    if (!this.config.userToken) {
      emailValue = localStorage.getItem('abi-widget-user-email') || '';
      if (!emailValue) {
        const formErr = this.shadow.querySelector('#abi-ticket-form-error') as HTMLElement | null;
        if (formErr) {
          formErr.textContent = '⚠️ Email verification is required before submitting.';
          formErr.style.display = 'flex';
        } else {
          alert('Email verification is required.');
        }
        return;
      }
    }

    const formErr = this.shadow.querySelector('#abi-ticket-form-error') as HTMLElement | null;
    const subjectErr = this.shadow.querySelector('#abi-subject-error') as HTMLElement | null;
    const descErr = this.shadow.querySelector('#abi-desc-error') as HTMLElement | null;

    if (formErr) formErr.style.display = 'none';

    let isValid = true;
    if (!subjectValue.trim() || subjectValue.trim().length < 3) {
      isValid = false;
      subjectInput?.classList.add('error');
      if (subjectErr) {
        subjectErr.textContent = 'Subject must be at least 3 characters.';
        subjectErr.style.display = 'flex';
      }
    } else {
      subjectInput?.classList.remove('error');
      if (subjectErr) subjectErr.style.display = 'none';
    }

    if (!descValue.trim() || descValue.trim().length < 5) {
      isValid = false;
      descInput?.classList.add('error');
      if (descErr) {
        descErr.textContent = 'Description must be at least 5 characters.';
        descErr.style.display = 'flex';
      }
    } else {
      descInput?.classList.remove('error');
      if (descErr) descErr.style.display = 'none';
    }

    if (!isValid) {
      if (subjectValue.trim().length < 3) {
        subjectInput?.focus();
      } else {
        descInput?.focus();
      }
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Submitting...';

    // Collect complete device diagnostics
    const diagnostics = collectDeviceDiagnostics();
    const consoleLogs = ConsoleCapturer.getEntries();
    const networkLogs = NetworkCapturer.getEntries();
    const errors = ErrorCapturer.getEntries();

    // Resolve PreAuth or Claim case reference from host cookies and URL fragment
    const caseContext = this.resolveCaseRefNumber();
    // Resolve Group Tenant ID from selected_mappedTenantId cookie on /Group URLs
    const tenantContext = this.resolveGroupTenantContext();

    // Strip any bracket tags if user had any, ensuring clean subject
    const cleanUserSubject = subjectValue
      .replace(/^\[(PreAuth|Claim|Case\s*Ref)[^\]]*\]\s*/i, '')
      .trim();

    const finalSubject = caseContext
      ? `[Case Ref: #${caseContext.caseRefNumber}] ${cleanUserSubject}`
      : cleanUserSubject;

    let finalDesc = descValue.trim();
    if (caseContext && !finalDesc.includes(`Case Ref Number: ${caseContext.caseRefNumber}`)) {
      finalDesc = `${finalDesc}\n\n---\n📌 Case Ref Number: ${caseContext.caseRefNumber}`;
    }
    if (tenantContext && !finalDesc.includes(`Tenant ID: ${tenantContext.tenantId}`)) {
      finalDesc = finalDesc.includes('\n\n---\n')
        ? `${finalDesc}\n🏥 Tenant ID: ${tenantContext.tenantId}`
        : `${finalDesc}\n\n---\n🏥 Tenant ID: ${tenantContext.tenantId}`;
    }

    const payload = {
      subject: finalSubject,
      description: finalDesc,
      priority: priorityValue,
      ...(productValue ? { product: productValue } : {}),
      ...(orgValue.trim() ? { organization: orgValue.trim() } : {}),
      customFields: {
        ...(caseContext
          ? {
              caseRefNumber: caseContext.caseRefNumber,
              moduleType: caseContext.moduleType,
              sourceCookie: caseContext.sourceCookie,
            }
          : {}),
        ...(tenantContext
          ? {
              mappedTenantId: tenantContext.tenantId,
              tenantSourceCookie: tenantContext.sourceCookie,
              urlType: tenantContext.urlType,
            }
          : {}),
      },
      channel: 'WIDGET',
      type: 'INCIDENT',
      diagnostics: {
        ...diagnostics,
        ...(caseContext
          ? {
              caseRefNumber: caseContext.caseRefNumber,
              moduleType: caseContext.moduleType,
              sourceCookie: caseContext.sourceCookie,
            }
          : {}),
        ...(tenantContext
          ? {
              mappedTenantId: tenantContext.tenantId,
              tenantSourceCookie: tenantContext.sourceCookie,
              urlType: tenantContext.urlType,
            }
          : {}),
        consoleLogs,
        networkLogs,
        errors,
      },
      attachmentIds: this.attachedMedia.map((m) => m.mediaAssetId),
    };

    try {
      const res = await fetch(`${this.config.apiUrl}/api/v1/tickets`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...this.getHeaders(),
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const resText = await res.text();
        let errorMsg = 'Failed to submit ticket. Please try again.';
        try {
          const errJson = JSON.parse(resText);
          if (errJson.message) errorMsg = errJson.message;
          if (Array.isArray(errJson.details) && errJson.details.length > 0) {
            errorMsg = errJson.details.map((d: any) => `${d.path ? d.path + ': ' : ''}${d.message}`).join(', ');
          }
        } catch {
          if (resText && !resText.includes('<html')) errorMsg = resText;
        }
        throw new Error(errorMsg);
      }

      const ticket = await res.json();
      this.attachedMedia = [];
      this.ticketDraft = {
        subject: '',
        product: '',
        organization: '',
        description: '',
        priority: 'NORMAL',
      };
      this.activeTab = 'tickets';
      this.render();

      // Wait for tickets to load FIRST, then show the banner on top
      await this.loadMyTickets();

      const container = this.shadow.querySelector('#abi-my-tickets-container');
      if (container) {
        const banner = document.createElement('div');
        banner.style.cssText = `
          padding: 10px 14px; margin-bottom: 10px; border-radius: 8px;
          background: #dcfce7; color: #166534; font-size: 12px; font-weight: 600;
          display: flex; align-items: center; gap: 6px;
          border: 1px solid #bbf7d0;
        `;
        banner.textContent = `✅ Ticket #${ticket.number} submitted successfully!`;
        container.prepend(banner);
        setTimeout(() => banner.remove(), 6000);
      }
    } catch (err) {
      const formErrEl = this.shadow.querySelector('#abi-ticket-form-error') as HTMLElement | null;
      if (formErrEl) {
        formErrEl.textContent = `⚠️ ${err instanceof Error ? err.message : String(err)}`;
        formErrEl.style.display = 'flex';
        formErrEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } else {
        alert(`Failed to submit ticket: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      // Re-enable submit button (may have been re-rendered, so re-query)
      const btn = this.shadow.querySelector('#abi-submit-ticket-btn') as HTMLButtonElement;
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Submit Ticket';
      }
    }
  }

  private chatPollTimer: ReturnType<typeof setInterval> | null = null;
  private lastMessageCount = 0;

  private initChatSocket() {
    const startBtn = this.shadow.querySelector('#abi-chat-start-btn');
    if (startBtn) {
      startBtn.addEventListener('click', () => {
        const emailInput = this.shadow.querySelector('#abi-chat-email-input') as HTMLInputElement;
        const email = emailInput?.value?.trim();
        if (email && email.includes('@')) {
          localStorage.setItem('abi-widget-user-email', email);
          this.uploader.setWidgetUserEmail(email);
          this.render();
          this.initChatSocket();
        } else {
          alert('Please enter a valid email address.');
        }
      });
      return;
    }

    const stream = this.shadow.querySelector('#abi-chat-stream');
    const input = this.shadow.querySelector('#abi-chat-msg-input') as HTMLInputElement;
    const sendBtn = this.shadow.querySelector('#abi-chat-send-btn') as HTMLButtonElement;

    if (!stream || !input || !sendBtn) return;

    // Handle Enter key to send
    input.addEventListener('keydown', (e: Event) => {
      if ((e as KeyboardEvent).key === 'Enter') {
        e.preventDefault();
        sendBtn.click();
      }
    });

    sendBtn.addEventListener('click', async () => {
      const text = input.value.trim();
      if (!text) return;
      input.value = '';

      try {
        if (!this.currentConversationId) {
          await this.createChatConversation(text);
          await this.loadChatHistory();
          this.startChatPolling();
        } else {
          await this.sendChatMessage(text);
          // Fast-sync latest messages immediately
          const res = await fetch(
            `${this.config.apiUrl}/api/v1/chat/conversations/${this.currentConversationId}/messages?pageSize=50`,
            { headers: this.getHeaders() },
          );
          if (res.ok) {
            const data = await res.json();
            const msgs = data.messages || [];
            const newMsgs = msgs.filter((m: any) => !this.knownChatMessageIds.has(m.id));
            const liveStream = this.shadow.querySelector('#abi-chat-stream');
            if (liveStream) {
              for (const m of newMsgs) {
                this.knownChatMessageIds.add(m.id);
                const isMe = m.sender?.kind === 'CUSTOMER';
                this.appendChatBubble(
                  liveStream,
                  m.body || '',
                  isMe,
                  m.sender?.fullName || (isMe ? 'You' : 'Support Agent'),
                  m.createdAt,
                );
              }
              liveStream.scrollTop = liveStream.scrollHeight;
            }
          }
        }
      } catch (err) {
        const liveStream = this.shadow.querySelector('#abi-chat-stream');
        if (liveStream) {
          this.appendChatBubble(
            liveStream,
            `⚠️ Failed to send: ${err instanceof Error ? err.message : 'Unknown error'}`,
            false,
            'System',
            new Date().toISOString(),
          );
        }
      }
    });

    // If there's already an active conversation, load history with spinner and start polling
    if (this.currentConversationId) {
      this.loadChatHistory().then(() => {
        this.startChatPolling();
      });
    }
  }

  private async createChatConversation(initialMessage: string) {
    const headers = {
      'content-type': 'application/json',
      ...this.getHeaders(),
    };

    const caseContext = this.resolveCaseRefNumber();
    const tenantContext = this.resolveGroupTenantContext();
    const chatSubject = caseContext
      ? `Live Chat [Case Ref: #${caseContext.caseRefNumber}]`
      : 'Live Chat Support';

    // Concatenate Case Ref Number only in front of the very first message of a new live chat
    let formattedInitialMessage = initialMessage.trim();
    if (caseContext) {
      const cleanMsg = formattedInitialMessage.replace(
        /^\[(PreAuth|Claim|Case\s*Ref)[^\]]*\]\s*/i,
        '',
      );
      formattedInitialMessage = `[Case Ref: #${caseContext.caseRefNumber}] ${cleanMsg}`;
    }

    const chatCustomFields =
      caseContext || tenantContext
        ? {
            ...(caseContext
              ? {
                  caseRefNumber: caseContext.caseRefNumber,
                  moduleType: caseContext.moduleType,
                  sourceCookie: caseContext.sourceCookie,
                }
              : {}),
            ...(tenantContext
              ? {
                  mappedTenantId: tenantContext.tenantId,
                  tenantSourceCookie: tenantContext.sourceCookie,
                  urlType: tenantContext.urlType,
                }
              : {}),
          }
        : undefined;

    const res = await fetch(`${this.config.apiUrl}/api/v1/chat/conversations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        subject: chatSubject,
        initialMessage: formattedInitialMessage,
        pageUrl: window.location.href,
        customFields: chatCustomFields,
      }),
    });

    if (!res.ok) {
      throw new Error(`Failed to start chat: ${(await res.text()).slice(0, 100)}`);
    }

    const conv = await res.json();
    this.currentConversationId = conv.id;
    localStorage.setItem('abi-widget-chat-conv-id', conv.id);
    this.lastMessageCount = 1;
  }

  private async sendChatMessage(body: string) {
    if (!this.currentConversationId) return;

    const headers = {
      'content-type': 'application/json',
      ...this.getHeaders(),
    };

    const res = await fetch(
      `${this.config.apiUrl}/api/v1/chat/conversations/${this.currentConversationId}/messages`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ body }),
      },
    );

    if (!res.ok) {
      throw new Error(`Failed to send message: ${(await res.text()).slice(0, 100)}`);
    }

    this.lastMessageCount++;
  }

  private async loadChatHistory() {
    if (!this.currentConversationId) return;

    const stream = this.shadow.querySelector('#abi-chat-stream');
    if (!stream) return;

    // Show clean animated spinner while conversation loads
    stream.innerHTML = `
      <div id="abi-chat-loading-spinner" style="display: flex; flex-direction: column; align-items: center; justify-content: center; height: 180px; gap: 10px; width: 100%;">
        <div style="width: 26px; height: 26px; border: 3px solid var(--abi-border, #e2e8f0); border-top-color: var(--abi-primary, #2563eb); border-radius: 50%; animation: abi-spin 0.8s linear infinite;"></div>
        <span style="font-size: 12px; font-weight: 500; color: var(--abi-text-muted, #64748b);">Loading conversation...</span>
      </div>
    `;

    const headers = this.getHeaders();

    try {
      // First check if conversation is closed
      const convRes = await fetch(
        `${this.config.apiUrl}/api/v1/chat/conversations/${this.currentConversationId}`,
        { headers },
      );
      if (convRes.ok) {
        const conv = await convRes.json();
        if (conv.status === 'CLOSED') {
          this.isConversationClosed = true;
          this.stopChatPolling();
        } else {
          this.isConversationClosed = false;
        }
      }

      const res = await fetch(
        `${this.config.apiUrl}/api/v1/chat/conversations/${this.currentConversationId}/messages?pageSize=50`,
        { headers },
      );

      if (!res.ok) {
        stream.innerHTML = `<p style="font-size: 12px; color: var(--abi-text-muted); text-align: center;">Could not load chat messages.</p>`;
        return;
      }

      const data = await res.json();
      const msgs = data.messages || [];
      this.knownChatMessageIds = new Set(msgs.map((m: any) => m.id));
      this.lastMessageCount = msgs.length;

      // Clear spinner and render all messages
      stream.innerHTML = '';

      for (const m of msgs) {
        if (m.kind === 'SYSTEM') {
          const sys = document.createElement('div');
          sys.style.cssText =
            'text-align: center; font-size: 11px; color: var(--abi-text-muted); padding: 4px 0;';
          sys.textContent = `── ${m.body} ──`;
          stream.appendChild(sys);
        } else {
          const isMe = m.sender?.kind === 'CUSTOMER';
          this.appendChatBubble(
            stream,
            m.body || '',
            isMe,
            m.sender?.fullName || (isMe ? 'You' : 'Support Agent'),
            m.createdAt,
          );
        }
      }

      stream.scrollTop = stream.scrollHeight;
    } catch {
      stream.innerHTML = `<p style="font-size: 12px; color: var(--abi-text-muted); text-align: center;">Could not load chat history.</p>`;
    }
  }

  private startChatPolling() {
    this.stopChatPolling();

    this.chatPollTimer = setInterval(async () => {
      if (
        !this.isOpen ||
        this.activeTab !== 'chat' ||
        !this.currentConversationId
      ) {
        return;
      }

      const stream = this.shadow.querySelector('#abi-chat-stream');
      if (!stream) return;

      const headers = this.getHeaders();

      try {
        const convRes = await fetch(
          `${this.config.apiUrl}/api/v1/chat/conversations/${this.currentConversationId}`,
          { headers },
        );
        if (convRes.ok) {
          const conv = await convRes.json();
          if (conv.status === 'CLOSED') {
            this.isConversationClosed = true;
            this.stopChatPolling();
            this.render();
            await this.loadChatHistory();
            return;
          }
        }

        const res = await fetch(
          `${this.config.apiUrl}/api/v1/chat/conversations/${this.currentConversationId}/messages?pageSize=50`,
          { headers },
        );

        if (!res.ok) return;

        const data = await res.json();
        const msgs = data.messages || [];

        const newMsgs = msgs.filter((m: any) => !this.knownChatMessageIds.has(m.id));
        if (newMsgs.length > 0) {
          const wasNearBottom =
            stream.scrollHeight - stream.scrollTop <= stream.clientHeight + 100;

          for (const m of newMsgs) {
            this.knownChatMessageIds.add(m.id);
            if (m.kind === 'SYSTEM') {
              const sys = document.createElement('div');
              sys.style.cssText =
                'text-align: center; font-size: 11px; color: var(--abi-text-muted); padding: 4px 0;';
              sys.textContent = `── ${m.body} ──`;
              stream.appendChild(sys);
            } else {
              const isMe = m.sender?.kind === 'CUSTOMER';
              this.appendChatBubble(
                stream,
                m.body || '',
                isMe,
                m.sender?.fullName || (isMe ? 'You' : 'Support Agent'),
                m.createdAt,
              );
            }
          }

          this.lastMessageCount = msgs.length;

          if (wasNearBottom) {
            stream.scrollTop = stream.scrollHeight;
          }
        }
      } catch {
        /* silently ignore poll errors */
      }
    }, 3000);
  }

  private stopChatPolling() {
    if (this.chatPollTimer) {
      clearInterval(this.chatPollTimer);
      this.chatPollTimer = null;
    }
  }

  private appendChatBubble(
    stream: Element,
    text: string,
    isCustomer: boolean,
    senderName: string,
    createdAt: string,
  ) {
    const container = document.createElement('div');
    container.className = 'abi-chat-bubble-container';
    container.style.alignSelf = isCustomer ? 'flex-end' : 'flex-start';
    container.style.display = 'flex';
    container.style.flexDirection = 'column';
    container.style.gap = '4px';

    const row = document.createElement('div');
    row.style.display = 'flex';
    row.style.gap = '8px';
    row.style.flexDirection = isCustomer ? 'row-reverse' : 'row';
    row.style.alignItems = 'flex-end';

    const avatar = document.createElement('div');
    avatar.style.cssText = `
      width: 24px;
      height: 24px;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 9px;
      font-weight: 700;
      color: #ffffff;
      flex-shrink: 0;
      box-shadow: 0 1px 3px rgba(0,0,0,0.05);
    `;

    if (isCustomer) {
      avatar.style.background = 'linear-gradient(135deg, #64748b, #475569)';
      avatar.textContent = 'U';
    } else {
      avatar.style.background =
        'linear-gradient(135deg, var(--abi-primary), var(--abi-primary-hover))';
      avatar.textContent = 'S';
    }

    const bubble = document.createElement('div');
    bubble.className = `abi-chat-msg ${isCustomer ? 'customer' : 'agent'}`;
    bubble.textContent = text;

    row.appendChild(avatar);
    row.appendChild(bubble);

    const meta = document.createElement('div');
    meta.className = 'abi-chat-msg-meta';
    meta.style.alignSelf = isCustomer ? 'flex-end' : 'flex-start';
    meta.style.paddingLeft = isCustomer ? '0' : '32px';
    meta.style.paddingRight = isCustomer ? '32px' : '0';
    meta.textContent = `${senderName} · ${this.timeAgo(createdAt)}`;

    container.appendChild(row);
    container.appendChild(meta);

    stream.appendChild(container);
    stream.scrollTop = stream.scrollHeight;
  }

  destroy() {
    this.stopCaseRefWatcher();
    if (this.chatPollTimer) {
      clearInterval(this.chatPollTimer);
      this.chatPollTimer = null;
    }
    if (this.ticketPollTimer) {
      clearInterval(this.ticketPollTimer);
      this.ticketPollTimer = null;
    }
    this.socket?.disconnect();
    this.rootEl.remove();
  }
}
