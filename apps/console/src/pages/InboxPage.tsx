import React, { useEffect, useState, useCallback, useLayoutEffect, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Filter,
  RotateCw,
  Plus,
  UserCheck,
  ArrowUpRight,
  ArrowLeft,
  ExternalLink,
  CheckSquare,
  Square,
  Trash2,
  ChevronDown,
  ChevronUp,
  Paperclip,
  FileText,
  Image as ImageIcon,
  Video as VideoIcon,
  Music,
  Eye,
  Download,
  User,
  X,
  GitMerge,
  Globe,
  Loader2,
  Grid,
  Zap,
  Mail,
  MailOpen,
  MoreVertical,
  Check,
  MessageSquare,
  Phone,
} from 'lucide-react';
import { ApiClient } from '../api/client';
import { TicketsApi } from '../api/tickets';
import { StatusBadge, PriorityPill, TierBadge, ChannelBadge, getChannelBadge } from '../components/common/Badge';
import { LoadingSpinner } from '../components/common/LoadingSpinner';
import { TicketCard, TicketSummary } from '../components/tickets/TicketCard';
import { CreateTicketModal } from '../components/tickets/CreateTicketModal';
import { MergeTicketsModal } from '../components/tickets/MergeTicketsModal';
import { StatusPopover, NOTE_REQUIRED_STATUSES } from '../components/tickets/StatusPopover';
import { PriorityPopover } from '../components/tickets/PriorityPopover';
import { TierPopover } from '../components/tickets/TierPopover';
import { TransferTierModal } from '../components/tickets/TransferTierModal';
import { StatusTransitionModal } from '../components/tickets/StatusTransitionModal';
import { TicketTagManager } from '../components/tickets/TicketTagManager';
import { TicketCategoryManager } from '../components/tickets/TicketCategoryManager';
import { AssignmentPopover } from '../components/tickets/AssignmentPopover';
import { MediaPlayer, MediaAssetItem, getMediaType } from '../components/media/MediaPlayer';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useSearch } from '../context/SearchContext';
import { FormattedEmailContent } from '../components/common/FormattedEmailContent';
import { ActionNoteViewer } from '../components/common/ActionNoteBox';
import { useSocket } from '../context/SocketContext';
import { isUserScopedToTicket } from '../utils/ticketScope';

// Gmail-style visual attachment preview card
const InboxAttachmentCard: React.FC<{
  media: any;
  onPreview: (media: any, url: string) => void;
}> = ({ media, onPreview }) => {
  const [inlineUrl, setInlineUrl] = useState<string | null>(media.downloadUrl || null);
  const [loading, setLoading] = useState(false);

  const typeInfo = getMediaType(media);
  const sizeStr = media.sizeBytes ? `${Math.round(media.sizeBytes / 1024)} KB` : '';
  const displayName = media.originalFilename || media.filename || 'Attachment';

  const loadInlineUrl = async (): Promise<string | null> => {
    if (inlineUrl) return inlineUrl;
    setLoading(true);
    try {
      const res = await ApiClient.post<{ url: string }>(`/media/${media.id}/download`, {
        disposition: 'inline',
      });
      setInlineUrl(res.url);
      return res.url;
    } catch {
      return null;
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (typeInfo.isImage && !inlineUrl) {
      loadInlineUrl();
    }
  }, [media.id, typeInfo.isImage]);

  const handleOpenPreview = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const url = await loadInlineUrl();
    if (url) {
      onPreview(media, url);
    }
  };

  const handleDownload = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      const res = await ApiClient.post<{ url: string }>(`/media/${media.id}/download`, {
        disposition: 'attachment',
      });
      const a = document.createElement('a');
      a.href = res.url;
      a.download = displayName;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } catch (err) {
      console.error('Download failed:', err);
    }
  };

  return (
    <div
      onClick={handleOpenPreview}
      style={{
        width: '180px',
        backgroundColor: 'var(--bg-surface)',
        border: '1px solid var(--border-medium, #e2e8f0)',
        borderRadius: '8px',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        boxShadow: '0 1px 3px rgba(0, 0, 0, 0.05)',
        cursor: 'pointer',
        transition: 'all 0.15s ease',
        flexShrink: 0,
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.borderColor = 'var(--primary, #2563eb)';
        e.currentTarget.style.boxShadow = '0 4px 6px -1px rgba(0, 0, 0, 0.1)';
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.borderColor = 'var(--border-medium, #e2e8f0)';
        e.currentTarget.style.boxShadow = '0 1px 3px rgba(0, 0, 0, 0.05)';
      }}
      title={`Click to preview ${displayName}`}
    >
      {/* Top Preview Area (Gmail Style) */}
      <div
        style={{
          height: '95px',
          backgroundColor: 'var(--bg-app, #f8fafc)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden',
          position: 'relative',
          borderBottom: '1px solid var(--border-subtle)',
        }}
      >
        {typeInfo.isImage ? (
          inlineUrl ? (
            <img
              src={inlineUrl}
              alt={displayName}
              style={{ width: '100%', height: '100%', objectFit: 'cover', backgroundColor: '#ffffff' }}
            />
          ) : (
            <div style={{ color: 'var(--text-muted)', fontSize: '11px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }}>
              <ImageIcon size={22} color="#0284c7" />
              <span>{loading ? 'Loading...' : 'Photo'}</span>
            </div>
          )
        ) : typeInfo.isPdf ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }}>
            <div
              style={{
                width: '34px',
                height: '34px',
                borderRadius: '6px',
                backgroundColor: '#fee2e2',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <FileText size={18} color="#dc2626" />
            </div>
            <span style={{ fontSize: '10px', fontWeight: 600, color: 'var(--text-secondary)' }}>PDF Document</span>
          </div>
        ) : typeInfo.isVideo ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }}>
            <div
              style={{
                width: '34px',
                height: '34px',
                borderRadius: '6px',
                backgroundColor: '#f3e8ff',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <VideoIcon size={18} color="#9333ea" />
            </div>
            <span style={{ fontSize: '10px', fontWeight: 600, color: 'var(--text-secondary)' }}>Video</span>
          </div>
        ) : typeInfo.isAudio ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }}>
            <div
              style={{
                width: '34px',
                height: '34px',
                borderRadius: '6px',
                backgroundColor: '#fef3c7',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Music size={18} color="#d97706" />
            </div>
            <span style={{ fontSize: '10px', fontWeight: 600, color: 'var(--text-secondary)' }}>Audio</span>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }}>
            <div
              style={{
                width: '34px',
                height: '34px',
                borderRadius: '6px',
                backgroundColor: '#e2e8f0',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Paperclip size={18} color="#475569" />
            </div>
            <span style={{ fontSize: '10px', fontWeight: 600, color: 'var(--text-secondary)' }}>Attachment</span>
          </div>
        )}
      </div>

      {/* Bottom Footer Info + Action Buttons */}
      <div
        style={{
          padding: '6px 8px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          backgroundColor: 'var(--bg-surface)',
          gap: '4px',
        }}
      >
        <div style={{ minWidth: 0, flex: 1 }}>
          <div
            style={{
              fontSize: '11px',
              fontWeight: 600,
              color: 'var(--text-primary)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
            title={displayName}
          >
            {displayName}
          </div>
          {sizeStr && (
            <div style={{ fontSize: '9.5px', color: 'var(--text-muted)', marginTop: '1px' }}>
              {sizeStr}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '3px', flexShrink: 0 }}>
          <button
            type="button"
            onClick={handleOpenPreview}
            style={{
              padding: '3px 5px',
              border: '1px solid var(--border-subtle)',
              borderRadius: '4px',
              backgroundColor: 'var(--bg-hover)',
              color: 'var(--primary)',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
            title="Preview"
          >
            <Eye size={11} />
          </button>
          <button
            type="button"
            onClick={handleDownload}
            style={{
              padding: '3px 5px',
              border: '1px solid var(--border-subtle)',
              borderRadius: '4px',
              backgroundColor: 'var(--bg-hover)',
              color: 'var(--text-secondary)',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
            title="Download"
          >
            <Download size={11} />
          </button>
        </div>
      </div>
    </div>
  );
};

const filterConversationComments = (list: any[]): any[] =>
  (list || []).filter(
    (c: any) =>
      c.systemLabel !== 'Merge Automation' &&
      c.systemLabel !== 'Unmerge Action' &&
      !c.body?.startsWith('Merged ') &&
      !c.body?.startsWith('Merged into ') &&
      !c.body?.startsWith('Unmerged ') &&
      !c.body?.includes('into this ticket:') &&
      !c.body?.includes('has been unmerged from this ticket.'),
  );

export const InboxPage: React.FC = () => {
  const navigate = useNavigate();
  const { user, activeBrandId } = useAuth();
  const toast = useToast();

  const handleDownloadMedia = async (mediaId: string, filename: string, e?: React.MouseEvent) => {
    if (e) {
      e.stopPropagation();
      e.preventDefault();
    }
    try {
      const res = await ApiClient.post<{ url: string }>(`/media/${mediaId}/download`, {
        disposition: 'attachment',
      });
      const a = document.createElement('a');
      a.href = res.url;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } catch (err) {
      console.error('Download failed:', err);
      toast.error('Failed to download file');
    }
  };

  const [searchParams, setSearchParams] = useSearchParams();
  const [tickets, setTickets] = useState<TicketSummary[]>([]);
  const [selectedTicket, setSelectedTicket] = useState<TicketSummary | null>(null);
  const [selectedMedia, setSelectedMedia] = useState<MediaAssetItem[]>([]);
  const [selectedComments, setSelectedComments] = useState<any[]>([]);
  const [isMediaLoading, setIsMediaLoading] = useState(false);
  const [isCommentsLoading, setIsCommentsLoading] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [isLoading, setIsLoading] = useState(true);
  const [page, setPage] = useState<number>(1);
  const [totalCount, setTotalCount] = useState<number>(0);
  const [hasMore, setHasMore] = useState<boolean>(false);
  const [isLoadingMore, setIsLoadingMore] = useState<boolean>(false);
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [isMergeOpen, setIsMergeOpen] = useState(false);
  const [isBulkDeleteOpen, setIsBulkDeleteOpen] = useState(false);
  const [isBulkDeleting, setIsBulkDeleting] = useState(false);

  const isAdmin = Boolean(
    user?.roles?.some((r: string) =>
      ['ADMIN', 'TENANT_ADMIN', 'PLATFORM_ADMIN', 'SUPER_ADMIN'].includes(r.toUpperCase()),
    ),
  );
  const [expandedCommentIds, setExpandedCommentIds] = useState<Set<string>>(new Set());
  const [isDescriptionExpanded, setIsDescriptionExpanded] = useState<boolean>(true);
  const [expandedMergedTicketIds, setExpandedMergedTicketIds] = useState<Set<string>>(new Set());
  const [mergedTicketDetails, setMergedTicketDetails] = useState<Record<string, { ticket: any; comments: any[]; mergeNote?: string | null; mergedBy?: string | null; isLoading: boolean }>>({});
  const [previewLightbox, setPreviewLightbox] = useState<{ media: any; url: string } | null>(null);
  const [pendingStatusTransition, setPendingStatusTransition] = useState<{
    toStatus: string;
    requiresComment?: boolean;
  } | null>(null);
  const [pendingTier, setPendingTier] = useState<string | null>(null);
  const [isMobileQuickActionsOpen, setIsMobileQuickActionsOpen] = useState(false);
  const headerToolbarRef = useRef<HTMLDivElement>(null);
  const [isHeaderOverflowing, setIsHeaderOverflowing] = useState(false);

  useLayoutEffect(() => {
    const el = headerToolbarRef.current;
    if (!el) return;

    const evaluateOverflow = () => {
      // If scrollWidth exceeds clientWidth by more than 2px, it's overflowing
      if (el.scrollWidth > el.clientWidth + 2) {
        setIsHeaderOverflowing(true);
      } else {
        const leftEl = el.firstElementChild as HTMLElement;
        const rightEl = el.lastElementChild as HTMLElement;
        if (leftEl && rightEl) {
          // Check if there is enough room to restore the full text button (~140px clearance)
          const currentTotal = leftEl.scrollWidth + rightEl.scrollWidth + 140;
          if (currentTotal < el.clientWidth) {
            setIsHeaderOverflowing(false);
          }
        }
      }
    };

    evaluateOverflow();
    const ro = new ResizeObserver(evaluateOverflow);
    ro.observe(el);
    window.addEventListener('resize', evaluateOverflow);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', evaluateOverflow);
    };
  }, [
    selectedTicket?.id,
    selectedTicket?.priority,
    selectedTicket?.category,
    selectedTicket?.tags,
    (selectedTicket as any)?.organization,
    (selectedTicket as any)?.product,
    (selectedTicket as any)?.customFields?.organization,
    (selectedTicket as any)?.customFields?.product,
  ]);
  const [unreadTicketIds, setUnreadTicketIds] = useState<Set<string>>(() => {
    try {
      const key = user?.id ? `unread_ticket_ids_${user.id}` : 'unread_ticket_ids';
      return new Set(JSON.parse(localStorage.getItem(key) || '[]'));
    } catch {
      return new Set();
    }
  });

  const { socket } = useSocket();

  useEffect(() => {
    try {
      const key = user?.id ? `unread_ticket_ids_${user.id}` : 'unread_ticket_ids';
      const stored = new Set<string>(JSON.parse(localStorage.getItem(key) || '[]'));
      setUnreadTicketIds(stored);
    } catch {}
  }, [user?.id]);

  useEffect(() => {
    try {
      const key = user?.id ? `unread_ticket_ids_${user.id}` : 'unread_ticket_ids';
      localStorage.setItem(key, JSON.stringify(Array.from(unreadTicketIds)));
      window.dispatchEvent(new Event('unread_tickets_updated'));
    } catch {}
  }, [unreadTicketIds, user?.id]);

  const [isMoreMenuOpen, setIsMoreMenuOpen] = useState(false);
  const [unreadFirst, setUnreadFirst] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isMoreMenuOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setIsMoreMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isMoreMenuOpen]);

  const handleMarkAllAsRead = async () => {
    setIsMoreMenuOpen(false);
    if (selectedIds.size > 0) {
      const targetIds = Array.from(selectedIds);
      const targetSet = new Set(targetIds);
      setUnreadTicketIds((prev) => {
        const next = new Set(prev);
        for (const id of targetIds) next.delete(id);
        return next;
      });
      setTickets((prev) =>
        prev.map((t) => (targetSet.has(t.id) ? { ...t, isUnread: false } : t)),
      );
      setSelectedIds(new Set());
      try {
        await ApiClient.post('/tickets/read-batch', { ticketIds: targetIds });
        toast.success(
          `Marked ${targetIds.length} ticket${targetIds.length > 1 ? 's' : ''} as read`,
        );
      } catch {
        toast.error('Failed to mark selected tickets as read');
      }
      return;
    }

    setUnreadTicketIds(new Set());
    setTickets((prev) => prev.map((t) => ({ ...t, isUnread: false })));
    try {
      await ApiClient.post('/tickets/read-all', {});
      toast.success('All tickets marked as read');
    } catch {
      toast.error('Failed to mark all tickets as read');
    }
  };

  // Filters
  const [statusFilter, setStatusFilter] = useState<string>('ALL_OPEN');
  const [priorityFilter, setPriorityFilter] = useState<string>('');
  const [tierFilter, setTierFilter] = useState<string>('');
  const {
    debouncedSearchQuery,
    selectedTag,
    setSelectedTag,
    selectedCategory,
    setSelectedCategory,
    selectedOrganization,
    setSelectedOrganization,
    selectedProduct,
    setSelectedProduct,
  } = useSearch();

  useEffect(() => {
    loadTickets();
  }, [
    activeBrandId,
    statusFilter,
    priorityFilter,
    tierFilter,
    debouncedSearchQuery,
    selectedTag,
    selectedCategory,
    selectedOrganization,
    selectedProduct,
  ]);

  // Automatically load complete ticket details, description, media, and comments when a ticket is selected with AbortController
  useEffect(() => {
    if (!selectedTicket?.id) {
      setSelectedComments([]);
      setSelectedMedia([]);
      setIsCommentsLoading(false);
      setIsMediaLoading(false);
      return;
    }

    const controller = new AbortController();
    const signal = controller.signal;

    setIsCommentsLoading(true);
    setIsMediaLoading(true);

    // 1. Fetch complete ticket details in background (diagnostics metadata, customFields, linksTo)
    TicketsApi.getById(selectedTicket.id, { signal })
      .then((fullTicket: any) => {
        if (!signal.aborted && fullTicket && fullTicket.id === selectedTicket.id) {
          setSelectedTicket((prev) => {
            if (!prev || prev.id !== fullTicket.id) return prev;
            return {
              ...prev,
              ...fullTicket,
              description: fullTicket.description || fullTicket.comments?.[0]?.body || prev.description,
              requester: fullTicket.requester || prev.requester,
            };
          });
        }
      })
      .catch((err) => {
        if (err?.name === 'AbortError' || err?.message?.includes('aborted')) return;
      });

    // 2. Fetch conversation comments in background
    ApiClient.get<any>(`/tickets/${selectedTicket.id}/comments?pageSize=100`, undefined, { signal })
      .then((res: any) => {
        if (!signal.aborted) {
          const list = res?.comments || res?.items || (Array.isArray(res) ? res : []);
          setSelectedComments(filterConversationComments(list));
        }
      })
      .catch((err) => {
        if (err?.name === 'AbortError' || err?.message?.includes('aborted')) return;
        if (!signal.aborted) setSelectedComments([]);
      })
      .finally(() => {
        if (!signal.aborted) setIsCommentsLoading(false);
      });

    // 3. Fetch media assets in background
    ApiClient.get<MediaAssetItem[]>(`/tickets/${selectedTicket.id}/media`, undefined, { signal })
      .then((media) => {
        if (!signal.aborted) setSelectedMedia(media);
      })
      .catch((err) => {
        if (err?.name === 'AbortError' || err?.message?.includes('aborted')) return;
        if (!signal.aborted) setSelectedMedia([]);
      })
      .finally(() => {
        if (!signal.aborted) setIsMediaLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [selectedTicket?.id]);

  // Sort comments descending (newest first)
  const sortedComments = React.useMemo(
    () =>
      [...selectedComments].sort(
        (a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      ),
    [selectedComments],
  );

  // Synchronize initial expanded states: when replies exist, collapse description and expand latest reply
  useEffect(() => {
    if (sortedComments.length > 0) {
      setIsDescriptionExpanded(false);
      const latestId = sortedComments[0]?.id;
      setExpandedCommentIds(new Set(latestId ? [latestId] : []));
    } else {
      setIsDescriptionExpanded(true);
      setExpandedCommentIds(new Set());
    }
  }, [sortedComments]);

  const toggleComment = (id: string) => {
    setExpandedCommentIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const isAllExpanded =
    isDescriptionExpanded &&
    (sortedComments.length === 0 || sortedComments.every((c: any) => expandedCommentIds.has(c.id)));

  const toggleExpandAll = () => {
    if (isAllExpanded) {
      setIsDescriptionExpanded(false);
      const latestId = sortedComments[0]?.id;
      setExpandedCommentIds(new Set(latestId ? [latestId] : []));
    } else {
      setIsDescriptionExpanded(true);
      setExpandedCommentIds(new Set(sortedComments.map((c: any) => c.id)));
    }
  };

  const getInitials = (name?: string) => {
    if (!name) return '??';
    const parts = name.trim().split(/\s+/);
    if (parts.length === 1) return parts[0].substring(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  };

  const formatAuthorNameMobile = (name?: string): string => {
    if (!name) return '';
    const parts = name.trim().split(/\s+/);
    if (parts.length > 2) {
      return `${parts[0]} ${parts[1]}...`;
    }
    return name;
  };

  const getCleanSnippet = (text?: string) => {
    if (!text) return '';

    let cleaned = '';
    try {
      if (typeof window !== 'undefined' && (text.includes('<') || text.includes('&'))) {
        const doc = new DOMParser().parseFromString(text, 'text/html');
        doc.querySelectorAll('style, script, xml, head, meta, link').forEach((el) => el.remove());
        cleaned = (doc.body?.textContent || doc.body?.innerText || '').trim();
      }
    } catch {
      cleaned = '';
    }

    if (!cleaned) {
      // Fallback regex cleaning
      const raw = text.replace(/<[^>]*$/g, '');
      cleaned = raw
        .replace(/<head[^>]*>[\s\S]*?<\/head>/gi, ' ')
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
        .replace(/<xml[^>]*>[\s\S]*?<\/xml>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&apos;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&#(\d+);/g, (_, dec) => {
          try {
            return String.fromCharCode(parseInt(dec, 10));
          } catch {
            return '';
          }
        });
    }

    // Strip email reply markers
    const replyHeaderMatch = cleaned.match(
      /\b(On\s+[A-Za-z]+,\s+[0-9]+.+?wrote:|-{2,}\s*Original Message\s*-{2,}|From:\s*|Sent:\s*|To:\s*)/i,
    );
    if (replyHeaderMatch && replyHeaderMatch.index !== undefined && replyHeaderMatch.index > 0) {
      cleaned = cleaned.substring(0, replyHeaderMatch.index);
    }

    // Collapse whitespace
    cleaned = cleaned.replace(/\s+/g, ' ').trim();
    return cleaned.length > 140 ? cleaned.slice(0, 140) + '...' : cleaned;
  };

  // Real-time WebSocket ticket updates (push live events)
  useEffect(() => {
    if (!socket) return;

    const handleTicketCreated = (data: any) => {
      const incoming = data.ticket;
      if (!incoming) return;

      // Restrict real-time incoming tickets to the user's assigned product scope
      if (!isUserScopedToTicket(incoming, user)) {
        return;
      }

      setTickets((prev) => {
        const exists = prev.some((t) => t.id === incoming.id);
        if (exists) return prev;
        return [incoming, ...prev];
      });

      setUnreadTicketIds((prev) => {
        const next = new Set(prev);
        next.add(incoming.id);
        return next;
      });
    };

    const handleTicketUpdated = (data: any) => {
      if (!data.ticketId) return;

      // If full ticket info is given and it's outside agent's product scope, remove it
      if (data.ticket && !isUserScopedToTicket(data.ticket, user)) {
        setTickets((prev) => prev.filter((t) => t.id !== data.ticketId));
        if (selectedTicket?.id === data.ticketId) {
          setSelectedTicket(null);
        }
        return;
      }

      setTickets((prev) =>
        prev.map((t) => (t.id === data.ticketId ? { ...t, ...data.ticket } : t))
      );
      if (selectedTicket?.id === data.ticketId && data.ticket) {
        setSelectedTicket((prev) => (prev ? { ...prev, ...data.ticket } : null));
      }
    };

    const handleTicketCommented = (data: any) => {
      if (!data.ticketId) return;

      // Bump ticket to top of list and update comment count if present
      setTickets((prev) => {
        const index = prev.findIndex((t) => t.id === data.ticketId);
        if (index === -1) return prev;
        const target = {
          ...prev[index],
          lastActivityAt: new Date().toISOString(),
          publicCommentCount: (prev[index].publicCommentCount || 0) + 1,
        };
        const others = prev.filter((t) => t.id !== data.ticketId);
        return [target, ...others];
      });

      // If viewing the ticket, refresh comments live
      if (selectedTicket?.id === data.ticketId) {
        ApiClient.get<any>(`/tickets/${data.ticketId}/comments?pageSize=100`)
          .then((res: any) => {
            const list = res?.comments || res?.items || (Array.isArray(res) ? res : []);
            setSelectedComments(filterConversationComments(list));
          })
          .catch(() => {});
      } else {
        setTickets((currentTickets) => {
          if (currentTickets.some((t) => t.id === data.ticketId)) {
            setUnreadTicketIds((prev) => {
              const next = new Set(prev);
              next.add(data.ticketId);
              return next;
            });
          }
          return currentTickets;
        });
      }
    };

    socket.on('ticket.created', handleTicketCreated);
    socket.on('ticket.updated', handleTicketUpdated);
    socket.on('ticket.commented', handleTicketCommented);

    return () => {
      socket.off('ticket.created', handleTicketCreated);
      socket.off('ticket.updated', handleTicketUpdated);
      socket.off('ticket.commented', handleTicketCommented);
    };
  }, [socket, selectedTicket?.id, user]);

  const loadTickets = async (reset = true) => {
    if (reset) {
      setIsLoading(true);
      setPage(1);
    }
    try {
      const params: Record<string, any> = {
        page: 1,
        pageSize: 50,
        brandId: activeBrandId || undefined,
        priority: priorityFilter || undefined,
        tier: tierFilter || undefined,
        tag: selectedTag?.slug || undefined,
        category: selectedCategory?.name || undefined,
        organization: selectedOrganization || undefined,
        product: selectedProduct || undefined,
        q:
          debouncedSearchQuery && debouncedSearchQuery.trim().length >= 2
            ? debouncedSearchQuery.trim()
            : undefined,
      };

      if (statusFilter === 'ALL_OPEN') {
        params.openOnly = 'true';
      } else if (statusFilter === 'UNASSIGNED') {
        params.unassigned = 'true';
        params.openOnly = 'true';
      } else if (statusFilter === 'MY_TICKETS') {
        params.assignee = 'me';
        params.openOnly = 'true';
        if (user?.id) params.assigneeId = user.id;
      } else if (statusFilter === 'ESCALATED') {
        params.tier = 'L2,L3,DEV,DEVOPS,QA';
        params.openOnly = 'true';
      } else if (statusFilter === 'RESOLVED') {
        params.status = 'RESOLVED,CLOSED,CANCELLED';
      } else if (statusFilter) {
        params.status = statusFilter;
      }

      const res = await TicketsApi.list(params);
      const list = res.tickets || res.items || (Array.isArray(res) ? res : []);
      const total = typeof res.total === 'number' ? res.total : list.length;
      const pages = res.pages || Math.ceil(total / 50) || 1;

      setTickets(list);
      setTotalCount(total);
      setPage(1);
      setHasMore(1 < pages);
      // Authoritative DB-backed unread state per user
      setUnreadTicketIds(new Set(list.filter((t: TicketSummary) => t.isUnread).map((t: TicketSummary) => t.id)));

      const isMobile = typeof window !== 'undefined' && window.innerWidth <= 768;
      const explicitParamId = searchParams.get('ticketId');
      const targetTicketId = explicitParamId || (!isMobile ? sessionStorage.getItem('last_selected_ticket_id') : null);
      const matched = targetTicketId ? list.find((t: any) => t.id === targetTicketId) : null;

      if (matched) {
        setSelectedTicket(matched);
      } else if (targetTicketId && (!selectedTicket || selectedTicket.id !== targetTicketId)) {
        TicketsApi.getById(targetTicketId)
          .then((t) => {
            if (t) {
              setSelectedTicket(t);
            } else if (!isMobile && list.length > 0 && (!selectedTicket || reset)) {
              setSelectedTicket(list[0]);
            }
          })
          .catch(() => {
            if (!isMobile && list.length > 0 && (!selectedTicket || reset)) {
              setSelectedTicket(list[0]);
            }
          });
      } else if (!isMobile && list.length > 0 && (!selectedTicket || reset)) {
        setSelectedTicket(list[0]);
      }
    } catch {
      // Fallback
    } finally {
      setIsLoading(false);
    }
  };

  const handleLoadMore = async () => {
    if (isLoadingMore || !hasMore) return;
    setIsLoadingMore(true);
    const nextPage = page + 1;

    try {
      const params: Record<string, any> = {
        page: nextPage,
        pageSize: 50,
        brandId: activeBrandId || undefined,
        priority: priorityFilter || undefined,
        tier: tierFilter || undefined,
        tag: selectedTag?.slug || undefined,
        category: selectedCategory?.name || undefined,
        organization: selectedOrganization || undefined,
        product: selectedProduct || undefined,
        q:
          debouncedSearchQuery && debouncedSearchQuery.trim().length >= 2
            ? debouncedSearchQuery.trim()
            : undefined,
      };

      if (statusFilter === 'ALL_OPEN') {
        params.openOnly = 'true';
      } else if (statusFilter === 'UNASSIGNED') {
        params.unassigned = 'true';
        params.openOnly = 'true';
      } else if (statusFilter === 'MY_TICKETS') {
        params.assignee = 'me';
        params.openOnly = 'true';
        if (user?.id) params.assigneeId = user.id;
      } else if (statusFilter === 'ESCALATED') {
        params.tier = 'L2,L3,DEV,DEVOPS,QA';
        params.openOnly = 'true';
      } else if (statusFilter === 'RESOLVED') {
        params.status = 'RESOLVED,CLOSED,CANCELLED';
      } else if (statusFilter) {
        params.status = statusFilter;
      }

      const res = await TicketsApi.list(params);
      const list = res.tickets || res.items || (Array.isArray(res) ? res : []);
      const total = typeof res.total === 'number' ? res.total : totalCount;
      const pages = res.pages || Math.ceil(total / 50) || 1;

      setTickets((prev) => {
        const existingIds = new Set(prev.map((t) => t.id));
        const newItems = list.filter((t: TicketSummary) => !existingIds.has(t.id));
        return [...prev, ...newItems];
      });

      setPage(nextPage);
      setTotalCount(total);
      setHasMore(nextPage < pages);
      setUnreadTicketIds((prev) => {
        const next = new Set(prev);
        for (const item of list as TicketSummary[]) {
          if (item.isUnread) next.add(item.id);
          else next.delete(item.id);
        }
        return next;
      });
    } catch (err: any) {
      toast.error(`Failed to load more tickets: ${err.message}`);
    } finally {
      setIsLoadingMore(false);
    }
  };

  const handleTicketCreated = (newTicket: TicketSummary) => {
    setTickets((prev) => {
      const exists = prev.some((t) => t.id === newTicket.id);
      if (exists) return prev;
      return [newTicket, ...prev];
    });
    handleSelectTicket(newTicket);
  };

  const handleSelectTicket = useCallback(
    (t: TicketSummary) => {
      setSelectedTicket((prev) => (prev?.id === t.id ? prev : t));
      try {
        sessionStorage.setItem('last_selected_ticket_id', t.id);
      } catch {}
      setSearchParams(
        (prev) => {
          if (prev.get('ticketId') === t.id) return prev;
          const next = new URLSearchParams(prev);
          next.set('ticketId', t.id);
          return next;
        },
        { replace: true }
      );
      setUnreadTicketIds((prev) => {
        if (!prev.has(t.id)) return prev;
        const next = new Set(prev);
        next.delete(t.id);
        return next;
      });
      ApiClient.post(`/tickets/${t.id}/read`, {}).catch(() => {});
    },
    [setSearchParams]
  );

  // Sync selectedTicket when ticketId query param or tickets list changes
  useEffect(() => {
    const isMobile = typeof window !== 'undefined' && window.innerWidth <= 768;
    const explicitParamId = searchParams.get('ticketId');
    const paramId = explicitParamId || (!isMobile ? sessionStorage.getItem('last_selected_ticket_id') : null);
    if (paramId) {
      setUnreadTicketIds((prev) => {
        if (!prev.has(paramId)) return prev;
        const next = new Set(prev);
        next.delete(paramId);
        return next;
      });
      ApiClient.post(`/tickets/${paramId}/read`, {}).catch(() => {});
      if (!selectedTicket || selectedTicket.id !== paramId) {
        const found = tickets.find((t) => t.id === paramId);
        if (found) {
          setSelectedTicket(found);
        } else if (tickets.length > 0) {
          TicketsApi.getById(paramId)
            .then((t) => {
              if (t) setSelectedTicket(t);
            })
            .catch(() => {});
        }
      }
    }
  }, [searchParams, tickets]);

  const toggleSelectTicket = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleMergeTickets = async (primaryTicketId: string, secondaryTicketIds: string[], note?: string) => {
    try {
      const updatedMaster: any = await TicketsApi.merge(primaryTicketId, secondaryTicketIds, note);
      toast.success(`Successfully merged ${secondaryTicketIds.length} ticket(s) into #${updatedMaster.number}`);
      setSelectedIds(new Set());
      await loadTickets(true);
      if (selectedTicket?.id === primaryTicketId || secondaryTicketIds.includes(selectedTicket?.id || '')) {
        setSelectedTicket(updatedMaster);
      }
    } catch (err: any) {
      toast.error(err?.response?.data?.message || err?.message || 'Failed to merge tickets');
      throw err;
    }
  };

  const handleUnmergeTicket = async (primaryTicketId: string, secondaryTicketId: string) => {
    try {
      const updatedMaster: any = await TicketsApi.unmerge(primaryTicketId, secondaryTicketId);
      toast.success('Ticket unmerged and restored to previous status.');
      await loadTickets(true);
      if (selectedTicket?.id === primaryTicketId || selectedTicket?.id === secondaryTicketId) {
        setSelectedTicket(updatedMaster);
      }
    } catch (err: any) {
      toast.error(err?.response?.data?.message || err?.message || 'Failed to unmerge ticket');
    }
  };

  const handleBulkDeleteTickets = async () => {
    if (selectedIds.size === 0) return;
    if (!isAdmin) {
      toast.error('Delete is allowed to admin role only');
      setIsBulkDeleteOpen(false);
      return;
    }
    setIsBulkDeleting(true);
    try {
      const ticketIdsArray = Array.from(selectedIds);
      const res: any = await TicketsApi.bulkDelete(ticketIdsArray);
      toast.success(res?.message || `Successfully deleted ${selectedIds.size} ticket(s).`);

      if (selectedTicket && selectedIds.has(selectedTicket.id)) {
        setSelectedTicket(null);
        setSelectedComments([]);
        setSelectedMedia([]);
      }

      setSelectedIds(new Set());
      setIsBulkDeleteOpen(false);
      await loadTickets(true);
    } catch (err: any) {
      console.error('Failed to delete tickets:', err);
      toast.error(err?.response?.data?.message || err?.message || 'Failed to delete selected tickets');
    } finally {
      setIsBulkDeleting(false);
    }
  };

  const handleQuickStatusChange = async (newStatus: string) => {
    if (!selectedTicket || newStatus === selectedTicket.status) return;

    if (['RESOLVED', 'CLOSED'].includes(newStatus)) {
      const missingFields: string[] = [];
      const tAny = selectedTicket as any;
      const org = (tAny.organization || tAny.customFields?.organization || '').trim();
      const prod = (tAny.product || tAny.customFields?.product || '').trim();
      const rca = (tAny.rootCause || tAny.customFields?.rca || tAny.customFields?.rootCause || '').trim();
      const capa = (tAny.capaNotes || tAny.customFields?.capa || tAny.customFields?.capaNotes || '').trim();

      if (!org) missingFields.push('Organization');
      if (!prod) missingFields.push('Product');
      if (!rca) missingFields.push('Root Cause');
      if (!capa) missingFields.push('CAPA');

      if (missingFields.length > 0) {
        const target = newStatus === 'RESOLVED' ? 'resolve' : 'close';
        toast.error(`Cannot ${target}: Missing ${missingFields.join(', ')}`);
        return;
      }
    }

    const requiresComment = NOTE_REQUIRED_STATUSES.includes(newStatus);
    if (requiresComment) {
      setPendingStatusTransition({ toStatus: newStatus, requiresComment });
      return;
    }
    await executeStatusTransition(newStatus);
  };

  const handleTierEscalate = (newTier: string) => {
    if (!selectedTicket || newTier === selectedTicket.tier) return;
    setPendingTier(newTier);
  };

  const reloadTicketThread = (ticketId: string) => {
    ApiClient.get<any>(`/tickets/${ticketId}/comments?pageSize=100`)
      .then((res: any) => {
        const list = res?.comments || res?.items || (Array.isArray(res) ? res : []);
        setSelectedComments(filterConversationComments(list));
      })
      .catch(() => {});

    ApiClient.get<MediaAssetItem[]>(`/tickets/${ticketId}/media`)
      .then((media) => {
        if (Array.isArray(media)) setSelectedMedia(media);
      })
      .catch(() => {});
  };

  const handleConfirmTierTransfer = async (reason: string, attachmentIds?: string[]) => {
    if (!selectedTicket || !pendingTier) return;
    try {
      await ApiClient.post(`/tickets/${selectedTicket.id}/escalate`, {
        toTier: pendingTier,
        reason,
        ...(attachmentIds && attachmentIds.length > 0 ? { attachments: attachmentIds } : {}),
      });
      setSelectedTicket((prev: any) => ({ ...prev, tier: pendingTier }));
      setTickets((prev) =>
        prev.map((t) => (t.id === selectedTicket.id ? { ...t, tier: pendingTier } : t))
      );
      toast.success(`Ticket #${selectedTicket.number} successfully moved to tier ${pendingTier}!`);
      setPendingTier(null);
      loadTickets();
      reloadTicketThread(selectedTicket.id);
    } catch (err: any) {
      toast.error(`Tier transfer failed: ${err.message}`);
      throw err;
    }
  };

  const executeStatusTransition = async (newStatus: string, comment?: string, attachmentIds?: string[]) => {
    if (!selectedTicket) return;

    if (['RESOLVED', 'CLOSED'].includes(newStatus)) {
      const missingFields: string[] = [];
      const tAny = selectedTicket as any;
      const org = (tAny.organization || tAny.customFields?.organization || '').trim();
      const prod = (tAny.product || tAny.customFields?.product || '').trim();
      const rca = (tAny.rootCause || tAny.customFields?.rca || tAny.customFields?.rootCause || '').trim();
      const capa = (tAny.capaNotes || tAny.customFields?.capa || tAny.customFields?.capaNotes || '').trim();

      if (!org) missingFields.push('Organization');
      if (!prod) missingFields.push('Product');
      if (!rca) missingFields.push('Root Cause');
      if (!capa) missingFields.push('CAPA');

      if (missingFields.length > 0) {
        const target = newStatus === 'RESOLVED' ? 'resolve' : 'close';
        toast.error(`Cannot ${target}: Missing ${missingFields.join(', ')}`);
        return;
      }
    }
    try {
      const res: any = await ApiClient.post(`/tickets/${selectedTicket.id}/transitions`, {
        toStatus: newStatus,
        comment,
        ...(attachmentIds && attachmentIds.length > 0 ? { attachments: attachmentIds } : {}),
      });
      const displayStatus = newStatus === 'OPEN' ? 'Open' : (newStatus === 'IN_PROGRESS' ? 'In Progress' : newStatus.replace(/_/g, ' '));
      if (res?.kind === 'pending_approval') {
        toast.info(`Transition to ${displayStatus} requires sign-off. Approval request submitted.`);
      } else {
        setSelectedTicket((prev: any) => ({ ...prev, status: newStatus }));
        setTickets((prev) =>
          prev.map((t) => (t.id === selectedTicket.id ? { ...t, status: newStatus } : t))
        );
        toast.success(`Ticket #${selectedTicket.number} status updated to ${displayStatus}`);
      }
      loadTickets();
      reloadTicketThread(selectedTicket.id);
    } catch (err: any) {
      toast.error(`Failed to update status: ${err.message}`);
      throw err;
    }
  };
  const canChangePriority =
    !!user &&
    Boolean(
      user.roles?.some((r: string) =>
        ['L1_SUPPORT', 'L2_SUPPORT', 'L3_SUPPORT', 'DEV_TEAM', 'DEVOPS_TEAM', 'TENANT_ADMIN', 'PLATFORM_ADMIN'].includes(r),
      ),
    );

  const handlePriorityChange = async (newPriority: string) => {
    if (!selectedTicket) return;
    try {
      await ApiClient.patch(`/tickets/${selectedTicket.id}`, { priority: newPriority });
      setSelectedTicket((prev: any) => ({ ...prev, priority: newPriority }));
      setTickets((prev) =>
        prev.map((t) => (t.id === selectedTicket.id ? { ...t, priority: newPriority } : t)),
      );
      toast.success(`Ticket priority updated to ${newPriority}!`);
    } catch (err: any) {
      toast.error(`Failed to update priority: ${err.message}`);
    }
  };

  const handleAssignToMe = async () => {
    if (!selectedTicket?.id || !user) return;
    try {
      const res: any = await ApiClient.post(`/tickets/${selectedTicket.id}/assign`, { assigneeId: user.id });
      const newAssignee = { id: user.id, fullName: user.fullName || user.email, email: user.email };
      setSelectedTicket((prev: any) => ({
        ...prev,
        status: res?.status || (prev?.status === 'NEW' ? 'OPEN' : prev?.status),
        assignee: newAssignee,
      }));
      setTickets((prev) =>
        prev.map((t) =>
          t.id === selectedTicket.id
            ? {
                ...t,
                status: res?.status || (t.status === 'NEW' ? 'OPEN' : t.status),
                assignee: newAssignee,
              }
            : t,
        ),
      );
      toast.success('Ticket successfully assigned to you!');
    } catch (err: any) {
      toast.error(`Assignment failed: ${err.message}`);
    }
  };

  return (
    <div
      className={`split-pane-layout ${selectedTicket ? 'has-selected' : ''}`}
      style={{ height: '100%', flex: 1, overflow: 'hidden' }}
    >
      {/* Left Pane: Ticket Stream & Filters */}
      <div className="split-left-pane" style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
        {/* Filters Bar */}
        <div
          style={{
            padding: '16px',
            borderBottom: '1px solid var(--border-subtle)',
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px' }}>
              <h2 style={{ fontSize: '16px', fontWeight: 700, color: 'var(--text-primary)' }}>
                Ticket Inbox
              </h2>
              {totalCount > 0 && (
                <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 500 }}>
                  {tickets.length} of {totalCount}
                </span>
              )}
            </div>
            <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
              <button onClick={() => setIsCreateOpen(true)} className="btn btn-primary btn-sm" style={{ marginRight: '4px' }}>
                <Plus size={14} /> New Ticket
              </button>
              <button
                type="button"
                onClick={() => loadTickets(true)}
                title="Refresh Tickets"
                disabled={isLoading}
                style={{
                  width: '30px',
                  height: '30px',
                  borderRadius: '50%',
                  border: 'none',
                  background: 'transparent',
                  color: 'var(--text-secondary, #475569)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: isLoading ? 'not-allowed' : 'pointer',
                  transition: 'background-color 0.15s ease',
                }}
                onMouseEnter={(e) => {
                  if (!isLoading) e.currentTarget.style.backgroundColor = 'var(--bg-hover, #f1f5f9)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = 'transparent';
                }}
              >
                <RotateCw size={15} style={{ animation: isLoading ? 'spin 1s linear infinite' : 'none' }} />
              </button>
              <div ref={moreMenuRef} style={{ position: 'relative' }}>
                <button
                  type="button"
                  onClick={() => setIsMoreMenuOpen((v) => !v)}
                  title="More actions"
                  aria-label="More actions"
                  style={{
                    width: '30px',
                    height: '30px',
                    borderRadius: '50%',
                    border: 'none',
                    background: isMoreMenuOpen ? 'var(--bg-hover, #f1f5f9)' : 'transparent',
                    color: 'var(--text-secondary, #475569)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                    transition: 'background-color 0.15s ease',
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.backgroundColor = 'var(--bg-hover, #f1f5f9)';
                  }}
                  onMouseLeave={(e) => {
                    if (!isMoreMenuOpen) e.currentTarget.style.backgroundColor = 'transparent';
                  }}
                >
                  <MoreVertical size={16} />
                </button>
                {isMoreMenuOpen && (
                  <div
                    style={{
                      position: 'absolute',
                      top: 'calc(100% + 6px)',
                      right: 0,
                      width: '230px',
                      backgroundColor: 'var(--bg-surface, #ffffff)',
                      border: '1px solid var(--border-subtle, #e2e8f0)',
                      borderRadius: '10px',
                      boxShadow: '0 10px 25px rgba(0, 0, 0, 0.12)',
                      padding: '6px 0',
                      zIndex: 50,
                    }}
                  >
                    <button
                      type="button"
                      onClick={handleMarkAllAsRead}
                      style={{
                        width: '100%',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '10px',
                        padding: '9px 14px',
                        background: 'transparent',
                        border: 'none',
                        cursor: 'pointer',
                        fontSize: '13px',
                        fontWeight: 500,
                        color: 'var(--text-primary, #0f172a)',
                        textAlign: 'left',
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.backgroundColor = 'var(--bg-hover, #f1f5f9)';
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.backgroundColor = 'transparent';
                      }}
                    >
                      <MailOpen size={15} style={{ color: 'var(--text-muted, #64748b)' }} />
                      <span>{selectedIds.size > 0 ? 'Mark as read' : 'Mark all as read'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setUnreadFirst((v) => !v);
                        setIsMoreMenuOpen(false);
                      }}
                      style={{
                        width: '100%',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '10px',
                        padding: '9px 14px',
                        background: unreadFirst ? 'var(--primary-surface, #eff6ff)' : 'transparent',
                        border: 'none',
                        cursor: 'pointer',
                        fontSize: '13px',
                        fontWeight: unreadFirst ? 600 : 500,
                        color: unreadFirst ? 'var(--primary, #2563eb)' : 'var(--text-primary, #0f172a)',
                        textAlign: 'left',
                      }}
                      onMouseEnter={(e) => {
                        if (!unreadFirst) e.currentTarget.style.backgroundColor = 'var(--bg-hover, #f1f5f9)';
                      }}
                      onMouseLeave={(e) => {
                        if (!unreadFirst) e.currentTarget.style.backgroundColor = 'transparent';
                      }}
                    >
                      <span style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <Zap size={15} style={{ color: unreadFirst ? 'var(--primary, #2563eb)' : 'var(--text-muted, #64748b)' }} />
                        <span>Unread first</span>
                      </span>
                      {unreadFirst && <Check size={14} style={{ color: 'var(--primary, #2563eb)' }} />}
                    </button>
                    <div
                      style={{
                        margin: '4px 0',
                        borderTop: '1px solid var(--border-subtle, #e2e8f0)',
                      }}
                    />
                    <div
                      style={{
                        padding: '8px 14px',
                        fontSize: '12px',
                        fontStyle: 'italic',
                        color: 'var(--text-muted, #64748b)',
                        lineHeight: 1.4,
                      }}
                    >
                      {selectedIds.size > 0
                        ? `${selectedIds.size} ticket${selectedIds.size > 1 ? 's' : ''} selected`
                        : 'Select tickets to see more actions'}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Status Tabs Segmented Control */}
          <div className="inbox-status-tabs-container">
            {[
              { id: 'ALL_OPEN', label: 'All Open' },
              { id: 'UNASSIGNED', label: 'Unassigned' },
              { id: 'MY_TICKETS', label: 'My Tickets' },
              { id: 'ESCALATED', label: 'Escalated' },
              { id: 'RESOLVED', label: 'Resolved' },
            ].map((tab) => (
              <button
                key={tab.id}
                onClick={() => setStatusFilter(tab.id)}
                className={`inbox-status-tab-btn ${statusFilter === tab.id ? 'active' : ''}`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* Bulk Action Toolbar */}
        {selectedIds.size > 0 && (
          <div
            style={{
              padding: '8px 16px',
              backgroundColor: 'var(--primary-surface)',
              borderBottom: '1px solid var(--primary-border)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              fontSize: '12px',
              fontWeight: 600,
            }}
          >
            <span>{selectedIds.size} selected</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <button
                type="button"
                onClick={() => {
                  if (!isAdmin) {
                    toast.error('Delete is allowed to admin role only');
                    return;
                  }
                  setIsBulkDeleteOpen(true);
                }}
                className="btn btn-danger btn-sm"
                style={{
                  padding: '3px 10px',
                  fontSize: '11px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                  fontWeight: 600,
                  backgroundColor: '#ef4444',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '4px',
                  cursor: 'pointer',
                }}
                title="Permanently delete selected tickets"
              >
                <Trash2 size={12} /> Delete ({selectedIds.size})
              </button>
              {selectedIds.size >= 2 && (
                <button
                  type="button"
                  onClick={() => setIsMergeOpen(true)}
                  className="btn btn-primary btn-sm"
                  style={{
                    padding: '3px 10px',
                    fontSize: '11px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    fontWeight: 600,
                  }}
                  title="Merge selected tickets into a master ticket"
                >
                  <GitMerge size={12} /> Merge ({selectedIds.size})
                </button>
              )}
              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="btn btn-secondary btn-sm"
                style={{ padding: '3px 8px', fontSize: '11px' }}
                title="Deselect all tickets"
              >
                Clear Selected
              </button>
            </div>
          </div>
        )}

        {/* Ticket List */}
        <div style={{ flex: 1, overflowY: 'auto' }}>
          {isLoading ? (
            <LoadingSpinner size={24} text="Fetching tickets..." />
          ) : tickets.length === 0 ? (
            <div
              style={{
                padding: '40px 20px',
                textAlign: 'center',
                color: 'var(--text-muted)',
                fontSize: '13px',
              }}
            >
              No tickets found in this queue.
            </div>
          ) : (
            <>
              {(unreadFirst
                ? [
                    ...tickets.filter((t) => unreadTicketIds.has(t.id) || t.isUnread),
                    ...tickets.filter((t) => !unreadTicketIds.has(t.id) && !t.isUnread),
                  ]
                : tickets
              ).map((t) => (
                <div
                  key={t.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    minWidth: 0,
                    width: '100%',
                  }}
                >
                  <button
                    onClick={(e) => toggleSelectTicket(t.id, e)}
                    style={{
                      background: 'transparent',
                      border: 'none',
                      padding: '0 8px 0 12px',
                      color: selectedIds.has(t.id) ? 'var(--primary)' : 'var(--text-muted)',
                      cursor: 'pointer',
                      flexShrink: 0,
                    }}
                  >
                    {selectedIds.has(t.id) ? <CheckSquare size={16} /> : <Square size={16} />}
                  </button>
                  <div style={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
                    <TicketCard
                      ticket={t}
                      isSelected={selectedTicket?.id === t.id}
                      isUnread={unreadTicketIds.has(t.id)}
                      onClick={() => handleSelectTicket(t)}
                    />
                  </div>
                </div>
              ))}
            </>
          )}
        </div>

        {/* Fixed Bottom Pagination & Status Bar */}
        {!isLoading && tickets.length > 0 && (
          <div
            style={{
              padding: '0 16px',
              borderTop: '1px solid var(--border-subtle)',
              backgroundColor: '#ffffff',
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              height: '58px',
              boxSizing: 'border-box',
            }}
          >
            {hasMore ? (
              <button
                type="button"
                onClick={handleLoadMore}
                disabled={isLoadingMore}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '8px',
                  padding: '6px 18px',
                  fontSize: '12px',
                  fontWeight: 600,
                  color: 'var(--text-primary)',
                  backgroundColor: 'var(--bg-surface-elevated, #f8fafc)',
                  border: '1px solid var(--border-subtle, #e2e8f0)',
                  borderRadius: '9999px',
                  boxShadow: '0 1px 2px 0 rgba(0, 0, 0, 0.05)',
                  cursor: isLoadingMore ? 'not-allowed' : 'pointer',
                  transition: 'all 0.15s ease',
                }}
                onMouseEnter={(e) => {
                  if (!isLoadingMore) {
                    e.currentTarget.style.backgroundColor = 'var(--primary-surface, #eff6ff)';
                    e.currentTarget.style.borderColor = 'var(--primary, #2563eb)';
                    e.currentTarget.style.color = 'var(--primary, #2563eb)';
                  }
                }}
                onMouseLeave={(e) => {
                  if (!isLoadingMore) {
                    e.currentTarget.style.backgroundColor = 'var(--bg-surface-elevated, #f8fafc)';
                    e.currentTarget.style.borderColor = 'var(--border-subtle, #e2e8f0)';
                    e.currentTarget.style.color = 'var(--text-primary)';
                  }
                }}
              >
                {isLoadingMore ? (
                  <>
                    <RotateCw size={13} style={{ animation: 'spin 1s linear infinite' }} />
                    <span>Loading more conversations...</span>
                  </>
                ) : (
                  <>
                    <ChevronDown size={14} style={{ opacity: 0.8 }} />
                    <span>Load more conversations</span>
                    <span
                      style={{
                        fontSize: '11px',
                        fontWeight: 500,
                        padding: '1px 6px',
                        borderRadius: '10px',
                        backgroundColor: 'rgba(0, 0, 0, 0.06)',
                      }}
                    >
                      {tickets.length} of {totalCount}
                    </span>
                  </>
                )}
              </button>
            ) : (
              <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                Showing all {tickets.length} conversations
              </span>
            )}
          </div>
        )}
      </div>

      {/* Right Pane: Quick Detail Workspace */}
      <div className="split-right-pane" style={{ height: '100%', overflow: 'hidden' }}>
        {selectedTicket ? (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              boxSizing: 'border-box',
              height: '100%',
              minHeight: 0,
              overflow: 'hidden',
            }}
          >
            {/* Top Workspace Content (Toolbar + Message Stream) */}
            <div
              className="inbox-detail-content-wrap"
              style={{
                flex: 1,
                minHeight: 0,
                overflow: 'hidden',
                display: 'flex',
                flexDirection: 'column',
                padding: '16px 20px 12px 20px',
                gap: '12px',
                boxSizing: 'border-box',
              }}
            >
              {/* Top Toolbar (Single Sleek Row Dock) */}
            <div
              ref={headerToolbarRef}
              className={`ticket-header-toolbar card ${isHeaderOverflowing ? 'header-compact-workspace' : ''}`}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '6px 10px',
                border: '1px solid var(--border-subtle)',
                borderRadius: '8px',
                backgroundColor: 'var(--bg-surface)',
                rowGap: '6px',
                columnGap: '8px',
                flexShrink: 0,
                margin: 0,
                flexWrap: 'wrap',
                position: 'relative',
                zIndex: 40,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', rowGap: '6px', columnGap: '6px', minWidth: 0, flex: '1 1 auto', overflow: 'visible' }}>
                <button
                  onClick={() => {
                    setSelectedTicket(null);
                    try {
                      sessionStorage.removeItem('last_selected_ticket_id');
                    } catch {}
                    setSearchParams(
                      (prev) => {
                        const next = new URLSearchParams(prev);
                        next.delete('ticketId');
                        return next;
                      },
                      { replace: true }
                    );
                  }}
                  className="ticket-header-back-btn mobile-only-back-btn"
                  title="Back to Ticket List"
                >
                  <ArrowLeft size={16} />
                </button>
                <span className="ticket-id-badge">
                  #{selectedTicket.number}
                </span>

                <div className="desktop-only-pill" style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', rowGap: '6px', columnGap: '6px' }}>
                  <PriorityPopover
                    priority={selectedTicket.priority}
                    onPriorityChange={handlePriorityChange}
                    disabled={!canChangePriority}
                    align="left"
                  />
                  <TicketCategoryManager
                    ticketId={selectedTicket.id}
                    category={selectedTicket.category}
                    onCategoryChange={(newCategory) => {
                      setSelectedTicket((prev: any) => ({ ...prev, category: newCategory }));
                      setTickets((prev) =>
                        prev.map((t) => (t.id === selectedTicket.id ? { ...t, category: newCategory } : t)),
                      );
                    }}
                  />
                  <TicketTagManager
                    ticketId={selectedTicket.id}
                    tags={selectedTicket.tags}
                    maxVisible={2}
                    onTagsChange={(newTags) => {
                      setSelectedTicket((prev: any) => ({ ...prev, tags: newTags }));
                      setTickets((prev) =>
                        prev.map((t) => (t.id === selectedTicket.id ? { ...t, tags: newTags } : t)),
                      );
                    }}
                  />
                  {((selectedTicket as any).customFields?.organization || (selectedTicket as any).organization) && (
                    <span
                      className="pill-badge"
                      style={{
                        backgroundColor: 'rgba(56, 189, 248, 0.12)',
                        color: '#0284c7',
                        border: '1px solid rgba(56, 189, 248, 0.25)',
                        maxWidth: '150px',
                        minWidth: 0,
                      }}
                      title={`Organization: ${(selectedTicket as any).customFields?.organization || (selectedTicket as any).organization}`}
                    >
                      <span style={{ flexShrink: 0 }}>🏢</span>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
                        {(selectedTicket as any).customFields?.organization || (selectedTicket as any).organization}
                      </span>
                    </span>
                  )}
                  {((selectedTicket as any).customFields?.product || (selectedTicket as any).product) && (
                    <span
                      className="pill-badge"
                      style={{
                        backgroundColor: 'rgba(168, 85, 247, 0.12)',
                        color: '#9333ea',
                        border: '1px solid rgba(168, 85, 247, 0.25)',
                        maxWidth: '120px',
                        minWidth: 0,
                      }}
                      title={`Product: ${(selectedTicket as any).customFields?.product || (selectedTicket as any).product}`}
                    >
                      <span style={{ flexShrink: 0 }}>📦</span>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
                        {(selectedTicket as any).customFields?.product || (selectedTicket as any).product}
                      </span>
                    </span>
                  )}
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0, marginLeft: 'auto' }}>
                <StatusPopover
                  status={selectedTicket.status}
                  onStatusChange={handleQuickStatusChange}
                  align="right"
                />

                {/* 9-Dots Grid Quick Actions Button (Mobile & Tablet) */}
                <button
                  type="button"
                  className="mobile-quick-actions-btn"
                  onClick={() => setIsMobileQuickActionsOpen(true)}
                  title="Ticket Quick Actions"
                >
                  <Grid size={16} />
                </button>

                <div className="desktop-only-pill" style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', rowGap: '6px', columnGap: '6px' }}>
                  <TierPopover
                    tier={selectedTicket.tier}
                    onTierSelect={handleTierEscalate}
                    align="right"
                  />
                </div>

                <button
                  type="button"
                  onClick={() => navigate(`/tickets/${selectedTicket.id}`)}
                  className={`btn btn-primary ticket-workspace-btn ${isHeaderOverflowing ? 'icon-only-btn' : ''}`}
                  title="Open Full Workspace"
                >
                  <ExternalLink size={13} />
                  <span className="ticket-workspace-btn-text">Open Full Workspace</span>
                </button>
              </div>
            </div>

            {/* Mobile Quick Action Bottom Sheet for Inbox Screen */}
            <div className={`mobile-action-sheet ${isMobileQuickActionsOpen ? 'open' : ''}`}>
              <div className="mobile-action-backdrop" onClick={() => setIsMobileQuickActionsOpen(false)} />
              <div className="mobile-action-drawer">
                <div className="mobile-action-drawer-header">
                  <div className="mobile-action-drawer-title">
                    <Zap size={18} color="var(--primary, #2563eb)" />
                    <span>Ticket Quick Actions</span>
                  </div>
                  <button
                    type="button"
                    className="mobile-action-drawer-close"
                    onClick={() => setIsMobileQuickActionsOpen(false)}
                  >
                    <X size={16} />
                  </button>
                </div>

                {/* Priority & Tier Section */}
                <div className="mobile-action-section">
                  <span className="mobile-action-section-title">Priority & Tier</span>
                  <div className="mobile-action-pills-row">
                    <PriorityPopover
                      priority={selectedTicket.priority}
                      onPriorityChange={handlePriorityChange}
                      disabled={!canChangePriority}
                      align="left"
                    />
                    <TierPopover
                      tier={selectedTicket.tier}
                      onTierSelect={handleTierEscalate}
                      align="left"
                    />
                  </div>
                </div>

                {/* Category & Tags Section */}
                <div className="mobile-action-section">
                  <span className="mobile-action-section-title">Category & Tags</span>
                  <div className="mobile-action-pills-row">
                    <TicketCategoryManager
                      ticketId={selectedTicket.id}
                      category={selectedTicket.category}
                      onCategoryChange={(newCategory) => {
                        setSelectedTicket((prev: any) => ({ ...prev, category: newCategory }));
                        setTickets((prev) =>
                          prev.map((t) => (t.id === selectedTicket.id ? { ...t, category: newCategory } : t)),
                        );
                      }}
                    />
                    <TicketTagManager
                      ticketId={selectedTicket.id}
                      tags={selectedTicket.tags}
                      maxVisible={3}
                      onTagsChange={(newTags) => {
                        setSelectedTicket((prev: any) => ({ ...prev, tags: newTags }));
                        setTickets((prev) =>
                          prev.map((t) => (t.id === selectedTicket.id ? { ...t, tags: newTags } : t)),
                        );
                      }}
                    />
                  </div>
                </div>

                {/* Assignment Section */}
                <div className="mobile-action-section">
                  <span className="mobile-action-section-title">Assignment</span>
                  <div className="mobile-action-pills-row">
                    <AssignmentPopover
                      ticketId={selectedTicket.id}
                      currentAssignee={
                        (selectedTicket as any).assignee
                          ? {
                              id: (selectedTicket as any).assignee.id || (selectedTicket as any).assigneeId || '',
                              fullName: (selectedTicket as any).assignee.fullName,
                              email: (selectedTicket as any).assignee.email || '',
                            }
                          : null
                      }
                      currentTeam={(selectedTicket as any).team || null}
                      currentTier={selectedTicket.tier}
                      ticketProduct={(selectedTicket as any).customFields?.product || (selectedTicket as any).product || null}
                      align="left"
                      onAssigned={(res) => {
                        setSelectedTicket((prev: any) => ({
                          ...prev,
                          ...(res.assignee !== undefined ? { assignee: res.assignee } : {}),
                          ...(res.team !== undefined ? { team: res.team } : {}),
                          ...(res.status ? { status: res.status } : {}),
                        }));
                        setTickets((prev) =>
                          prev.map((t) =>
                            t.id === selectedTicket.id
                              ? {
                                  ...t,
                                  ...(res.assignee !== undefined ? { assignee: res.assignee } : {}),
                                  ...(res.team !== undefined ? { team: res.team } : {}),
                                  ...(res.status ? { status: res.status } : {}),
                                }
                              : t,
                          ),
                        );
                      }}
                    />
                    {!isAdmin && (!selectedTicket.assignee || (selectedTicket.assignee as any).id !== user?.id) && (
                      <button
                        onClick={handleAssignToMe}
                        className="ticket-action-pill"
                        title="Assign to Myself"
                      >
                        <UserCheck size={14} /> Assign to Me
                      </button>
                    )}
                  </div>
                </div>

                {/* Organization & Product Section */}
                {(((selectedTicket as any).customFields?.organization || (selectedTicket as any).organization) ||
                  ((selectedTicket as any).customFields?.product || (selectedTicket as any).product)) && (
                  <div className="mobile-action-section">
                    <span className="mobile-action-section-title">Client & Product</span>
                    <div className="mobile-action-pills-row">
                      {((selectedTicket as any).customFields?.organization || (selectedTicket as any).organization) && (
                        <span
                          className="pill-badge"
                          style={{
                            backgroundColor: 'rgba(56, 189, 248, 0.12)',
                            color: '#0284c7',
                            border: '1px solid rgba(56, 189, 248, 0.25)',
                          }}
                          title="Organization"
                        >
                          🏢 {(selectedTicket as any).customFields?.organization || (selectedTicket as any).organization}
                        </span>
                      )}
                      {((selectedTicket as any).customFields?.product || (selectedTicket as any).product) && (
                        <span
                          className="pill-badge"
                          style={{
                            backgroundColor: 'rgba(168, 85, 247, 0.12)',
                            color: '#9333ea',
                            border: '1px solid rgba(168, 85, 247, 0.25)',
                          }}
                          title="Product"
                        >
                          📦 {(selectedTicket as any).customFields?.product || (selectedTicket as any).product}
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Ticket Subject Title Banner */}
            <div
              style={{
                padding: '12px 16px 10px',
                borderBottom: '1px solid var(--border-subtle)',
                backgroundColor: 'var(--bg-surface)',
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
                flexShrink: 0,
              }}
            >
              <h1
                style={{
                  fontSize: '16px',
                  fontWeight: 700,
                  color: 'var(--text-primary)',
                  margin: 0,
                  lineHeight: 1.35,
                  wordBreak: 'break-word',
                }}
              >
                {selectedTicket.subject}
              </h1>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  fontSize: '12px',
                  color: 'var(--text-secondary)',
                  flexWrap: 'wrap',
                }}
              >
                <span>
                  From <strong style={{ color: 'var(--text-primary)' }}>{selectedTicket.requester?.fullName || selectedTicket.requester?.email || 'Customer'}</strong>
                  {selectedTicket.requester?.email ? ` (${selectedTicket.requester.email})` : ''}
                </span>
                {selectedTicket.createdAt && (
                  <>
                    <span style={{ opacity: 0.5 }}>•</span>
                    <span>{new Date(selectedTicket.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short', hour12: true })}</span>
                  </>
                )}
                {selectedTicket.channel && (
                  <>
                    <span style={{ opacity: 0.5 }}>•</span>
                    <span style={{ textTransform: 'capitalize', fontWeight: 600 }}>via {selectedTicket.channel.toLowerCase()}</span>
                  </>
                )}
                {((selectedTicket as any).diagnosticBundle?.pageUrl || (selectedTicket as any).diagnostics?.pageUrl || (selectedTicket as any).customFields?.pageUrl || (selectedTicket as any).customFields?.originUrl) && (
                  <>
                    <span style={{ opacity: 0.5 }}>•</span>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        fontSize: '12px',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <Globe size={11} style={{ color: 'var(--primary)' }} />
                      <span style={{ fontWeight: 600 }}>Origin:</span>{' '}
                      <a
                        href={(selectedTicket as any).diagnosticBundle?.pageUrl || (selectedTicket as any).diagnostics?.pageUrl || (selectedTicket as any).customFields?.pageUrl || (selectedTicket as any).customFields?.originUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ color: '#2563eb', textDecoration: 'underline' }}
                      >
                        {(selectedTicket as any).diagnosticBundle?.pageUrl || (selectedTicket as any).diagnostics?.pageUrl || (selectedTicket as any).customFields?.pageUrl || (selectedTicket as any).customFields?.originUrl}
                      </a>
                    </span>
                  </>
                )}
              </div>
            </div>

            {/* Merged Secondary Tickets Banner (When viewing a Master Ticket) */}
            {((selectedTicket as any).linksTo?.filter((l: any) => l.type === 'MERGED_INTO') || []).length > 0 && (
              <div
                style={{
                  padding: '10px 16px',
                  backgroundColor: 'rgba(37, 99, 235, 0.05)',
                  borderBottom: '1px solid rgba(37, 99, 235, 0.15)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                  flexShrink: 0,
                  maxHeight: '420px',
                  overflowY: 'auto',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    fontSize: '12px',
                    fontWeight: 700,
                    color: 'var(--primary)',
                  }}
                >
                  <GitMerge size={14} />
                  <span>
                    Merged Tickets (
                    {
                      (selectedTicket as any).linksTo.filter((l: any) => l.type === 'MERGED_INTO')
                        .length
                    }
                    )
                  </span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {(selectedTicket as any).linksTo
                    .filter((l: any) => l.type === 'MERGED_INTO')
                    .map((link: any) => {
                      const secId = link.source?.id || link.fromTicketId;
                      const isExpanded = expandedMergedTicketIds.has(secId);
                      const details = mergedTicketDetails[secId];

                      const handleToggleMergedExpand = async () => {
                        setExpandedMergedTicketIds((prev) => {
                          const next = new Set(prev);
                          if (next.has(secId)) {
                            next.delete(secId);
                          } else {
                            next.add(secId);
                          }
                          return next;
                        });

                        if (!mergedTicketDetails[secId]?.ticket && !mergedTicketDetails[secId]?.isLoading) {
                          setMergedTicketDetails((prev) => ({
                            ...prev,
                            [secId]: { ticket: null, comments: [], isLoading: true },
                          }));
                          try {
                            const [fullSecTicket, commentsRes, eventsRes] = await Promise.all([
                              TicketsApi.getById(secId),
                              ApiClient.get<any>(`/tickets/${secId}/comments?pageSize=100`),
                              ApiClient.get<any>(`/tickets/${secId}/timeline`).catch(() => ({ events: [] })),
                            ]);
                            const rawComments = Array.isArray(commentsRes) ? commentsRes : commentsRes?.comments || [];
                            let mergeEvent = (eventsRes?.events || []).find((e: any) => e.type === 'MERGED' || e.rawType === 'MERGED');
                            let mergeNote = mergeEvent?.metadata?.note || null;
                            let mergedBy = mergeEvent?.actor?.fullName || mergeEvent?.actor?.displayName || mergeEvent?.actorLabel || mergeEvent?.actorName || null;

                            // Fallback: if note wasn't on secondary ticket event, check primary ticket timeline
                            if (!mergeNote && selectedTicket?.id) {
                              try {
                                const primaryTimeline = await ApiClient.get<any>(`/tickets/${selectedTicket.id}/timeline`).catch(() => ({ events: [] }));
                                const primaryMergeEvent = (primaryTimeline?.events || []).find((e: any) =>
                                  (e.type === 'MERGED' || e.rawType === 'MERGED') &&
                                  (e.metadata?.secondaryTicketIds?.includes(secId) || e.metadata?.secondaryTicketNumbers?.includes(fullSecTicket?.number))
                                );
                                if (primaryMergeEvent) {
                                  mergeNote = primaryMergeEvent?.metadata?.note || null;
                                  mergedBy = primaryMergeEvent?.actor?.fullName || primaryMergeEvent?.actor?.displayName || primaryMergeEvent?.actorLabel || primaryMergeEvent?.actorName || mergedBy;
                                }
                              } catch {
                                // ignore
                              }
                            }

                            setMergedTicketDetails((prev) => ({
                              ...prev,
                              [secId]: {
                                ticket: fullSecTicket,
                                comments: filterConversationComments(rawComments),
                                mergeNote,
                                mergedBy,
                                isLoading: false,
                              },
                            }));
                          } catch {
                            setMergedTicketDetails((prev) => ({
                              ...prev,
                              [secId]: { ticket: null, comments: [], isLoading: false },
                            }));
                          }
                        }
                      };

                      return (
                        <div
                          key={link.id}
                          style={{
                            backgroundColor: '#ffffff',
                            borderRadius: '8px',
                            border: isExpanded ? '1px solid var(--primary-border, #bfdbfe)' : '1px solid var(--border-subtle)',
                            overflow: 'hidden',
                            boxShadow: isExpanded ? 'var(--shadow-sm)' : 'none',
                            transition: 'all 0.15s ease',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              padding: '8px 12px',
                              backgroundColor: isExpanded ? 'var(--primary-surface, #eff6ff)' : '#ffffff',
                              borderBottom: isExpanded ? '1px solid var(--border-subtle)' : 'none',
                              fontSize: '12px',
                              gap: '8px',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: 1 }}>
                              <span
                                style={{
                                  fontWeight: 700,
                                  color: 'var(--primary)',
                                  backgroundColor: '#ffffff',
                                  padding: '1px 6px',
                                  borderRadius: '4px',
                                  border: '1px solid var(--border-subtle)',
                                  flexShrink: 0,
                                }}
                              >
                                #{link.source?.number}
                              </span>
                              <span
                                style={{
                                  color: 'var(--text-primary)',
                                  fontWeight: 600,
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {link.source?.subject}
                              </span>
                              <span style={{ fontSize: '11px', color: 'var(--text-muted)', flexShrink: 0 }}>
                                ({link.source?.requester?.fullName || link.source?.requester?.email || 'Requester'})
                              </span>
                            </div>

                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                              <button
                                type="button"
                                onClick={handleToggleMergedExpand}
                                className={`btn ${isExpanded ? 'btn-primary' : 'btn-secondary'} btn-sm`}
                                style={{
                                  fontSize: '11px',
                                  padding: '3px 8px',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '4px',
                                }}
                              >
                                {isExpanded ? 'Hide Content' : 'View Content'}
                                {isExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                              </button>
                              <button
                                type="button"
                                onClick={() => navigate(`/tickets/${selectedTicket.id}?tab=merged`)}
                                className="btn btn-ghost btn-sm"
                                style={{
                                  fontSize: '11px',
                                  padding: '3px 6px',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '3px',
                                  color: 'var(--text-secondary)',
                                }}
                                title="Open Merged tab in full workspace"
                              >
                                <ExternalLink size={12} />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleUnmergeTicket(selectedTicket.id, link.source?.id)}
                                className="btn btn-ghost btn-sm"
                                style={{
                                  fontSize: '11px',
                                  padding: '3px 8px',
                                  color: '#dc2626',
                                  border: '1px solid #fecaca',
                                  borderRadius: '4px',
                                }}
                                title="Unmerge ticket and restore to previous status"
                              >
                                Unmerge
                              </button>
                            </div>
                          </div>

                          {/* Expanded Content View (Matches Master Ticket Content View with Smooth Scrolling) */}
                          {isExpanded && (
                            <div
                              style={{
                                padding: '12px 14px',
                                backgroundColor: '#fafbfc',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '10px',
                                maxHeight: '350px',
                                overflowY: 'auto',
                              }}
                            >
                              {details?.isLoading ? (
                                <LoadingSpinner size={16} text="Loading merged ticket message..." />
                              ) : (
                                <>
                                  {/* Merged Ticket Merge Note Banner */}
                                  {details?.mergeNote && (
                                    <div
                                      style={{
                                        padding: '10px 12px',
                                        backgroundColor: '#f5f3ff',
                                        border: '1px solid #ddd6fe',
                                        borderRadius: '6px',
                                        display: 'flex',
                                        alignItems: 'flex-start',
                                        gap: '10px',
                                      }}
                                    >
                                      <div
                                        style={{
                                          width: '22px',
                                          height: '22px',
                                          borderRadius: '4px',
                                          backgroundColor: '#ede9fe',
                                          display: 'flex',
                                          alignItems: 'center',
                                          justifyContent: 'center',
                                          color: '#7c3aed',
                                          flexShrink: 0,
                                          marginTop: '1px',
                                        }}
                                      >
                                        <GitMerge size={12} />
                                      </div>
                                      <div style={{ flex: 1, minWidth: 0 }}>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '2px' }}>
                                          <span style={{ fontSize: '10.5px', fontWeight: 700, color: '#6d28d9', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                                            Merge Note
                                          </span>
                                          {details.mergedBy && (
                                            <span style={{ fontSize: '10.5px', color: '#8b5cf6', fontWeight: 500 }}>
                                              • by {details.mergedBy}
                                            </span>
                                          )}
                                        </div>
                                        <ActionNoteViewer content={details.mergeNote} style={{ color: '#4c1d95', fontSize: '12px', lineHeight: '1.45' }} />
                                      </div>
                                    </div>
                                  )}

                                  {/* Merged Ticket Initial Request Box */}
                                  <div
                                    style={{
                                      backgroundColor: '#ffffff',
                                      borderRadius: '6px',
                                      border: '1px solid var(--border-subtle)',
                                      padding: '10px 14px',
                                      maxHeight: '260px',
                                      overflowY: 'auto',
                                    }}
                                  >
                                    <div
                                      style={{
                                        fontSize: '11px',
                                        fontWeight: 700,
                                        color: 'var(--text-secondary)',
                                        marginBottom: '6px',
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: '6px',
                                      }}
                                    >
                                      <span style={{ backgroundColor: 'var(--bg-app)', padding: '1px 6px', borderRadius: '4px', border: '1px solid var(--border-subtle)' }}>
                                        Initial Request (#{link.source?.number})
                                      </span>
                                      <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>
                                        from {link.source?.requester?.fullName || link.source?.requester?.email || 'Requester'}
                                      </span>
                                    </div>
                                    <div style={{ fontSize: '13px', color: 'var(--text-primary)', lineHeight: 1.5 }}>
                                      <FormattedEmailContent
                                        text={details?.ticket?.description || link.source?.description || 'No message description.'}
                                      />
                                    </div>
                                  </div>

                                  {/* Merged Ticket Conversation History */}
                                  {details?.comments && details.comments.length > 0 && (
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                      <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--text-secondary)' }}>
                                        Replies ({details.comments.length}):
                                      </div>
                                      {details.comments.map((c: any) => {
                                        const isInt = c.visibility === 'INTERNAL' || c.isInternal;
                                        return (
                                          <div
                                            key={c.id}
                                            style={{
                                              backgroundColor: isInt ? '#fffbeb' : '#ffffff',
                                              border: isInt ? '1px solid #fde68a' : '1px solid var(--border-subtle)',
                                              borderRadius: '6px',
                                              padding: '8px 12px',
                                              display: 'flex',
                                              flexDirection: 'column',
                                              gap: '4px',
                                            }}
                                          >
                                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '11px' }}>
                                              <span style={{ fontWeight: 600, color: isInt ? '#92400e' : 'var(--text-primary)' }}>
                                                {c.author?.fullName || c.author?.email || 'Customer'}
                                                {isInt && (
                                                  <span style={{ marginLeft: '6px', fontSize: '10px', color: '#b45309', backgroundColor: '#fef3c7', padding: '1px 5px', borderRadius: '3px', fontWeight: 700 }}>
                                                    Internal Note
                                                  </span>
                                                )}
                                              </span>
                                              <span style={{ color: 'var(--text-muted)', fontSize: '10px' }}>
                                                {new Date(c.createdAt).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short', hour12: true })}
                                              </span>
                                            </div>
                                            <div style={{ fontSize: '12px', color: 'var(--text-primary)', lineHeight: 1.45 }}>
                                              <FormattedEmailContent text={c.body} />
                                            </div>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  )}
                                </>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                </div>
              </div>
            )}

            {/* Merged Into Master Ticket Banner (When viewing a Closed Secondary Ticket) */}
            {(selectedTicket as any).linksFrom?.find((l: any) => l.type === 'MERGED_INTO') && (
              <div
                style={{
                  padding: '10px 16px',
                  backgroundColor: '#fffbeb',
                  borderBottom: '1px solid #fef3c7',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: '12px',
                  color: '#92400e',
                  flexShrink: 0,
                  gap: '8px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <GitMerge size={14} />
                  <span>
                    This ticket has been merged into Master Ticket{' '}
                    <strong style={{ color: '#78350f' }}>
                      #{(selectedTicket as any).linksFrom.find((l: any) => l.type === 'MERGED_INTO')?.target?.number}
                    </strong>
                  </span>
                </div>
                <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
                  <button
                    type="button"
                    onClick={() => {
                      const targetId = (selectedTicket as any).linksFrom.find(
                        (l: any) => l.type === 'MERGED_INTO',
                      )?.target?.id;
                      if (targetId) {
                        TicketsApi.getById(targetId).then((t) => setSelectedTicket(t));
                      }
                    }}
                    className="btn btn-secondary btn-sm"
                    style={{ fontSize: '11px', padding: '2px 8px' }}
                  >
                    View Master Ticket
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const targetId = (selectedTicket as any).linksFrom.find(
                        (l: any) => l.type === 'MERGED_INTO',
                      )?.target?.id;
                      if (targetId) {
                        handleUnmergeTicket(targetId, selectedTicket.id);
                      }
                    }}
                    className="btn btn-danger btn-sm"
                    style={{ fontSize: '11px', padding: '2px 8px' }}
                    title="Unmerge and restore this ticket"
                  >
                    Unmerge
                  </button>
                </div>
              </div>
            )}

            {/* Middle Content Area: Conversation Thread with Thread Accordion */}
            <div
              className="inbox-conversation-thread-area"
              style={{
                flex: 1,
                minHeight: 0,
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
              }}
            >
              {/* Thread Header Bar & Expand/Collapse Toggle */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: '10px',
                  flexShrink: 0,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <h4
                    style={{
                      fontSize: '12px',
                      fontWeight: 700,
                      textTransform: 'uppercase',
                      color: 'var(--text-muted)',
                      margin: 0,
                      letterSpacing: '0.04em',
                    }}
                  >
                    Conversation Thread
                  </h4>
                  {selectedComments.length > 0 && (
                    <span
                      style={{
                        fontSize: '11px',
                        fontWeight: 700,
                        backgroundColor: 'rgba(37, 99, 235, 0.1)',
                        color: 'var(--primary, #2563eb)',
                        padding: '1px 8px',
                        borderRadius: '12px',
                      }}
                    >
                      {selectedComments.length} {selectedComments.length === 1 ? 'reply' : 'replies'}
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  onClick={toggleExpandAll}
                  style={{
                    background: 'none',
                    border: 'none',
                    color: 'var(--primary, #2563eb)',
                    fontSize: '12px',
                    fontWeight: 600,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    padding: '3px 8px',
                    borderRadius: '4px',
                  }}
                  onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = 'var(--bg-hover)')}
                  onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = 'transparent')}
                >
                  {isAllExpanded ? (
                    <>
                      <ChevronUp size={14} /> Collapse Previous
                    </>
                  ) : (
                    <>
                      <ChevronDown size={14} /> Expand All
                    </>
                  )}
                </button>
              </div>

              {/* Scrollable Accordion Stream */}
              <div
                className="inbox-conversation-accordion-stream"
                style={{
                  flex: 1,
                  minHeight: 0,
                  overflowY: 'auto',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                  padding: 0,
                }}
              >
                  {/* Subsequent Replies Accordion Items (Newest First) */}
                  {isCommentsLoading ? (
                    <div style={{ color: 'var(--text-muted)', fontSize: '12px', textAlign: 'center', padding: '16px 0' }}>
                      Loading replies…
                    </div>
                  ) : (
                    sortedComments.map((comment: any) => {
                      const isExpanded = expandedCommentIds.has(comment.id);
                      const commentMedia = selectedMedia.filter((m: any) => m.commentId === comment.id);
                      const isInternal = comment.visibility === 'INTERNAL';
                      const isCustomer =
                        comment.author?.kind === 'CUSTOMER' ||
                        comment.author?.kind === 'GUEST' ||
                        Boolean(
                          selectedTicket?.requester?.email &&
                            comment.author?.email &&
                            comment.author.email.toLowerCase() === selectedTicket.requester.email.toLowerCase(),
                        );
                      const isStaff = !isCustomer;
                      const authorName = comment.author?.fullName || comment.author?.email || (isStaff ? 'Staff Agent' : 'Customer');
                      const rawText = comment.body || '';
                      const plainSnippet = getCleanSnippet(rawText);

                      return (
                        <div
                          key={comment.id}
                          style={{
                            border: '1px solid var(--border-subtle)',
                            borderRadius: '8px',
                            backgroundColor: isInternal ? '#fffbeb' : 'var(--bg-surface)',
                            borderLeft: isInternal
                              ? '3px solid #f59e0b'
                              : isStaff
                              ? '3px solid #10b981'
                              : '3px solid var(--primary, #2563eb)',
                            transition: 'all 0.15s ease',
                            overflow: 'hidden',
                            flexShrink: 0,
                          }}
                        >
                          {/* Accordion Item Header / Collapsed Strip */}
                          <div
                            onClick={() => toggleComment(comment.id)}
                            style={{
                              padding: '10px 14px',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              cursor: 'pointer',
                              backgroundColor: isExpanded
                                ? isInternal
                                  ? '#fef3c7'
                                  : 'var(--bg-surface-elevated, #f8fafc)'
                                : 'transparent',
                              borderBottom: isExpanded ? '1px solid var(--border-subtle)' : 'none',
                            }}
                            onMouseEnter={(e) => {
                              if (!isExpanded) e.currentTarget.style.backgroundColor = isInternal ? '#fef3c7' : 'var(--bg-hover, #f1f5f9)';
                            }}
                            onMouseLeave={(e) => {
                              if (!isExpanded) e.currentTarget.style.backgroundColor = 'transparent';
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, flex: 1 }}>
                              <div
                                style={{
                                  width: '26px',
                                  height: '26px',
                                  borderRadius: '50%',
                                  backgroundColor: isInternal ? '#fde68a' : isStaff ? '#d1fae5' : '#e0f2fe',
                                  color: isInternal ? '#92400e' : isStaff ? '#065f46' : '#0369a1',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  fontSize: '11px',
                                  fontWeight: 700,
                                  flexShrink: 0,
                                  border: isInternal ? '1px solid #f59e0b' : isStaff ? '1px solid #10b981' : '1px solid #38bdf8',
                                }}
                              >
                                {getInitials(authorName)}
                              </div>

                              <span
                                className="thread-author-name"
                                title={authorName}
                                style={{ fontWeight: 700, fontSize: '12px', color: 'var(--text-primary)' }}
                              >
                                <span className="thread-author-name-desktop">{authorName}</span>
                                <span className="thread-author-name-mobile">{formatAuthorNameMobile(authorName)}</span>
                              </span>

                              {isInternal ? (
                                <span
                                  className="thread-reply-badge internal"
                                  style={{
                                    fontSize: '10px',
                                    color: '#b45309',
                                    backgroundColor: '#fef3c7',
                                    border: '1px solid #fde68a',
                                    padding: '1px 6px',
                                    borderRadius: '4px',
                                    fontWeight: 600,
                                    flexShrink: 0,
                                  }}
                                >
                                  <span className="note-badge-full">Internal Note</span>
                                  <span className="note-badge-short">Note</span>
                                </span>
                              ) : isStaff ? (
                                <span
                                  className="thread-reply-badge"
                                  style={{
                                    fontSize: '10px',
                                    color: '#15803d',
                                    backgroundColor: '#dcfce7',
                                    border: '1px solid #bbf7d0',
                                    padding: '1px 6px',
                                    borderRadius: '4px',
                                    fontWeight: 600,
                                    flexShrink: 0,
                                  }}
                                >
                                  <span className="reply-badge-full">Public Reply</span>
                                  <span className="reply-badge-short">Reply</span>
                                </span>
                              ) : (
                                <span
                                  className="thread-reply-badge"
                                  style={{
                                    fontSize: '10px',
                                    color: '#0369a1',
                                    backgroundColor: '#e0f2fe',
                                    border: '1px solid #bae6fd',
                                    padding: '1px 6px',
                                    borderRadius: '4px',
                                    fontWeight: 600,
                                    flexShrink: 0,
                                  }}
                                >
                                  <span className="reply-badge-full">Customer Reply</span>
                                  <span className="reply-badge-short">Reply</span>
                                </span>
                              )}

                              {!isExpanded && (
                                <span
                                  className="thread-header-snippet"
                                  style={{
                                    fontSize: '12px',
                                    color: 'var(--text-secondary)',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                    marginLeft: '4px',
                                    minWidth: 0,
                                    flex: 1,
                                  }}
                                >
                                  {plainSnippet || 'View message content...'}
                                </span>
                              )}
                            </div>

                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0, marginLeft: 'auto', paddingLeft: '8px' }}>
                              {commentMedia.length > 0 && (
                                <span
                                  style={{
                                    fontSize: '10px',
                                    fontWeight: 600,
                                    color: 'var(--text-muted)',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '3px',
                                    backgroundColor: 'var(--bg-hover)',
                                    padding: '2px 6px',
                                    borderRadius: '4px',
                                  }}
                                >
                                  <Paperclip size={11} /> {commentMedia.length}
                                </span>
                              )}
                              <span style={{ fontSize: '11px', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                                {comment.createdAt
                                  ? new Date(comment.createdAt).toLocaleDateString(undefined, {
                                      month: 'short',
                                      day: 'numeric',
                                      hour: 'numeric',
                                      minute: '2-digit',
                                      hour12: true,
                                    })
                                  : ''}
                              </span>
                              {isExpanded ? <ChevronUp size={15} color="var(--text-muted)" /> : <ChevronDown size={15} color="var(--text-muted)" />}
                            </div>
                          </div>

                          {/* Expanded Content View */}
                          {isExpanded && (
                            <div style={{ padding: '14px 16px', backgroundColor: isInternal ? '#fffdf5' : '#ffffff' }}>
                              {/* CC Badges */}
                              {comment.cc && comment.cc.length > 0 && (
                                <div
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    flexWrap: 'wrap',
                                    gap: '5px',
                                    marginBottom: '10px',
                                    paddingBottom: '8px',
                                    borderBottom: '1px solid var(--border-subtle, #e2e8f0)',
                                    fontSize: '11.5px',
                                    color: 'var(--text-muted, #64748b)',
                                  }}
                                >
                                  <span style={{ fontWeight: 600, fontSize: '11px' }}>CC:</span>
                                  {comment.cc.map((email: string) => (
                                    <span
                                      key={email}
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        backgroundColor: 'rgba(37, 99, 235, 0.08)',
                                        color: 'var(--primary, #2563eb)',
                                        border: '1px solid rgba(37, 99, 235, 0.2)',
                                        borderRadius: '10px',
                                        padding: '1px 7px',
                                        fontSize: '11px',
                                        fontWeight: 500,
                                      }}
                                    >
                                      {email}
                                    </span>
                                  ))}
                                </div>
                              )}

                              <div
                                style={{
                                  fontSize: '13px',
                                  lineHeight: '1.6',
                                  color: 'var(--text-primary)',
                                  wordBreak: 'break-word',
                                }}
                              >
                                <FormattedEmailContent text={comment.body} />
                              </div>

                              {/* In-Message Contextual Attachments (Gmail-Style Visual Cards) */}
                              {commentMedia.length > 0 && (
                                <div
                                  style={{
                                    display: 'flex',
                                    flexWrap: 'wrap',
                                    gap: '10px',
                                    marginTop: '8px',
                                    paddingTop: '10px',
                                    borderTop: '1px solid var(--border-subtle)',
                                  }}
                                >
                                  {commentMedia.map((m: any) => (
                                    <InboxAttachmentCard
                                      key={m.id}
                                      media={m}
                                      onPreview={(media, url) => setPreviewLightbox({ media, url })}
                                    />
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}

                  {/* Initial Description Accordion Item (Oldest at Bottom) */}
                  {(() => {
                    const rootMedia = selectedMedia.filter((m: any) => !m.commentId);
                    const authorName = selectedTicket.requester?.fullName || selectedTicket.requester?.email || 'Customer';
                    const rawText = selectedTicket.description || '';
                    const plainSnippet = getCleanSnippet(rawText);

                    return (
                      <div
                        key="initial-ticket-description"
                        style={{
                          border: '1px solid var(--border-subtle)',
                          borderRadius: '8px',
                          backgroundColor: 'var(--bg-surface)',
                          transition: 'all 0.15s ease',
                          overflow: 'hidden',
                          flexShrink: 0,
                        }}
                      >
                        {/* Accordion Item Header / Collapsed Strip */}
                        <div
                          onClick={() => setIsDescriptionExpanded((prev) => !prev)}
                          style={{
                            padding: '10px 14px',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            cursor: 'pointer',
                            backgroundColor: isDescriptionExpanded
                              ? 'var(--bg-surface-elevated, #f8fafc)'
                              : 'var(--bg-surface)',
                            borderBottom: isDescriptionExpanded ? '1px solid var(--border-subtle)' : 'none',
                          }}
                          onMouseEnter={(e) => {
                            if (!isDescriptionExpanded) e.currentTarget.style.backgroundColor = 'var(--bg-hover, #f1f5f9)';
                          }}
                          onMouseLeave={(e) => {
                            if (!isDescriptionExpanded) e.currentTarget.style.backgroundColor = 'var(--bg-surface)';
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: 1, overflow: 'hidden' }}>
                            <div
                              style={{
                                width: '26px',
                                height: '26px',
                                borderRadius: '50%',
                                backgroundColor: '#e2e8f0',
                                color: '#334155',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                fontSize: '11px',
                                fontWeight: 700,
                                flexShrink: 0,
                              }}
                            >
                              {getInitials(authorName)}
                            </div>

                            <span
                              className="thread-author-name"
                              title={authorName}
                              style={{ fontWeight: 700, fontSize: '12px', color: 'var(--text-primary)' }}
                            >
                              <span className="thread-author-name-desktop">{authorName}</span>
                              <span className="thread-author-name-mobile">{formatAuthorNameMobile(authorName)}</span>
                            </span>

                            <span
                              className="thread-initial-badge"
                              style={{
                                fontSize: '10px',
                                color: 'var(--text-muted)',
                                backgroundColor: 'var(--bg-app, #f1f5f9)',
                                border: '1px solid var(--border-subtle)',
                                padding: '1px 6px',
                                borderRadius: '4px',
                                fontWeight: 600,
                                flexShrink: 0,
                              }}
                            >
                              <span className="initial-badge-full">Initial Request</span>
                              <span className="initial-badge-short">Initial</span>
                            </span>

                            {!isDescriptionExpanded && (
                              <span
                                className="thread-header-snippet"
                                style={{
                                  fontSize: '12px',
                                  color: 'var(--text-secondary)',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                  marginLeft: '4px',
                                  minWidth: 0,
                                  flex: 1,
                                }}
                              >
                                {plainSnippet || 'View message content...'}
                              </span>
                            )}
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0, marginLeft: 'auto', paddingLeft: '8px' }}>
                            {rootMedia.length > 0 && (
                              <span
                                style={{
                                  fontSize: '10px',
                                  fontWeight: 600,
                                  color: 'var(--text-muted)',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '3px',
                                  backgroundColor: 'var(--bg-hover)',
                                  padding: '2px 6px',
                                  borderRadius: '4px',
                                }}
                              >
                                <Paperclip size={11} /> {rootMedia.length}
                              </span>
                            )}
                            <span style={{ fontSize: '11px', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                              {selectedTicket.createdAt
                                ? new Date(selectedTicket.createdAt).toLocaleDateString(undefined, {
                                    month: 'short',
                                    day: 'numeric',
                                    hour: 'numeric',
                                    minute: '2-digit',
                                    hour12: true,
                                  })
                                : ''}
                            </span>
                            {isDescriptionExpanded ? <ChevronUp size={15} color="var(--text-muted)" /> : <ChevronDown size={15} color="var(--text-muted)" />}
                          </div>
                        </div>

                        {/* Expanded Message Content */}
                        {isDescriptionExpanded && (
                          <div style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                            {/* Initial CC Badges */}
                            {(selectedTicket as any).cc && (selectedTicket as any).cc.length > 0 && (
                              <div
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  flexWrap: 'wrap',
                                  gap: '5px',
                                  marginBottom: '4px',
                                  paddingBottom: '8px',
                                  borderBottom: '1px solid var(--border-subtle, #e2e8f0)',
                                  fontSize: '11.5px',
                                  color: 'var(--text-muted, #64748b)',
                                }}
                              >
                                <span style={{ fontWeight: 600, fontSize: '11px' }}>CC:</span>
                                {(selectedTicket as any).cc.map((email: string) => (
                                  <span
                                    key={email}
                                    style={{
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      backgroundColor: 'rgba(37, 99, 235, 0.08)',
                                      color: 'var(--primary, #2563eb)',
                                      border: '1px solid rgba(37, 99, 235, 0.2)',
                                      borderRadius: '10px',
                                      padding: '1px 7px',
                                      fontSize: '11px',
                                      fontWeight: 500,
                                    }}
                                  >
                                    {email}
                                  </span>
                                ))}
                              </div>
                            )}

                            <div style={{ fontSize: '13px', color: 'var(--text-primary)', lineHeight: 1.5 }}>
                              <FormattedEmailContent text={selectedTicket.description} />
                            </div>

                            {/* In-Message Contextual Attachments (Gmail-Style Visual Cards) */}
                            {rootMedia.length > 0 && (
                              <div
                                style={{
                                  display: 'flex',
                                  flexWrap: 'wrap',
                                  gap: '10px',
                                  marginTop: '8px',
                                  paddingTop: '10px',
                                  borderTop: '1px solid var(--border-subtle)',
                                }}
                              >
                                {rootMedia.map((m: any) => (
                                  <InboxAttachmentCard
                                    key={m.id}
                                    media={m}
                                    onPreview={(media, url) => setPreviewLightbox({ media, url })}
                                  />
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
              </div>
            </div>

            {/* Bottom Compact Metadata Status Bar */}
            <div className="ticket-bottom-metadata-bar">
              <div className="ticket-bottom-metadata-item">
                <span className="metadata-label">Requester:</span>
                <strong className="metadata-value">{selectedTicket.requester?.fullName || 'Customer'}</strong>
                {selectedTicket.requester?.email && (
                  <span className="ticket-email-text">({selectedTicket.requester.email})</span>
                )}
              </div>

              <div className="ticket-bottom-metadata-item ticket-bottom-assignee-item">
                <div className="ticket-bottom-assignee-text" style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                  <span className="metadata-label">Assignee:</span>
                  <strong className="metadata-value">{selectedTicket.assignee?.fullName || 'Unassigned (Queue)'}</strong>
                </div>

                {/* Mobile: Channel colorful symbol aligned to the right on the same line */}
                <div className="channel-mobile-dock">
                  <ChannelBadge channel={selectedTicket.channel} iconOnly />
                </div>
              </div>

              {(selectedTicket.status === 'RESOLVED' || selectedTicket.status === 'CLOSED') &&
                selectedTicket.resolvedByName && (
                  <div className="ticket-bottom-metadata-item">
                    <span className="metadata-label">
                      {selectedTicket.status === 'CLOSED' && !selectedTicket.resolvedAt
                        ? 'Closed by:'
                        : 'Resolved by:'}
                    </span>
                    <strong className="metadata-value">{selectedTicket.resolvedByName}</strong>
                  </div>
                )}

              {/* Desktop: Standard separate channel column */}
              <div className="ticket-bottom-metadata-item channel-desktop-item">
                <span className="metadata-label">Channel:</span>
                <ChannelBadge channel={selectedTicket.channel} />
              </div>
            </div>
          </div>
        ) : (
          <div
            style={{
              flex: 1,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--text-muted)',
            }}
          >
            Select a ticket from the inbox to view details.
          </div>
        )}
      </div>

      {/* Create Ticket Modal */}
      <CreateTicketModal
        isOpen={isCreateOpen}
        onClose={() => setIsCreateOpen(false)}
        onCreated={handleTicketCreated}
      />

      {/* Merge Tickets Modal */}
      <MergeTicketsModal
        isOpen={isMergeOpen}
        onClose={() => setIsMergeOpen(false)}
        selectedTickets={tickets.filter((t) => selectedIds.has(t.id))}
        onConfirmMerge={handleMergeTickets}
      />

      {/* Bulk Delete Tickets Confirmation Modal */}
      {isBulkDeleteOpen && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: 'rgba(15, 23, 42, 0.45)',
            backdropFilter: 'blur(4px)',
            zIndex: 3000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '16px',
          }}
          onClick={() => !isBulkDeleting && setIsBulkDeleteOpen(false)}
        >
          <div
            style={{
              backgroundColor: 'var(--bg-surface, #ffffff)',
              borderRadius: '12px',
              maxWidth: '440px',
              width: '100%',
              padding: '24px',
              boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 8px 10px -6px rgba(0, 0, 0, 0.1)',
              border: '1px solid var(--border-subtle, #e2e8f0)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '14px' }}>
              <div
                style={{
                  width: '40px',
                  height: '40px',
                  borderRadius: '10px',
                  backgroundColor: '#fee2e2',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <Trash2 size={20} color="#dc2626" />
              </div>
              <div>
                <h3 style={{ fontSize: '16px', fontWeight: 700, color: 'var(--text-primary, #0f172a)', margin: 0 }}>
                  Delete {selectedIds.size} Ticket{selectedIds.size > 1 ? 's' : ''}?
                </h3>
                <p style={{ fontSize: '12px', color: 'var(--text-muted, #64748b)', margin: '2px 0 0 0' }}>
                  Permanent Database Deletion
                </p>
              </div>
            </div>

            <p style={{ fontSize: '13px', color: 'var(--text-secondary, #475569)', lineHeight: 1.5, marginBottom: '20px' }}>
              Are you sure you want to permanently delete <strong>{selectedIds.size} selected ticket{selectedIds.size > 1 ? 's' : ''}</strong> from the database? All associated comments, attachments, timeline events, and SLA clocks will be completely removed. <strong>This action cannot be undone.</strong>
            </p>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
              <button
                type="button"
                onClick={() => setIsBulkDeleteOpen(false)}
                disabled={isBulkDeleting}
                className="btn btn-secondary"
                style={{
                  height: '36px',
                  padding: '0 16px',
                  fontSize: '13px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  boxSizing: 'border-box',
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleBulkDeleteTickets}
                disabled={isBulkDeleting}
                className="btn btn-danger"
                style={{
                  height: '36px',
                  padding: '0 16px',
                  fontSize: '13px',
                  backgroundColor: '#dc2626',
                  color: '#ffffff',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px',
                  fontWeight: 600,
                  border: 'none',
                  borderRadius: '6px',
                  cursor: isBulkDeleting ? 'not-allowed' : 'pointer',
                  opacity: isBulkDeleting ? 0.85 : 1,
                  boxSizing: 'border-box',
                }}
              >
                {isBulkDeleting ? (
                  <>
                    <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> Deleting...
                  </>
                ) : (
                  <>
                    <Trash2 size={14} /> Yes, Delete Permanently
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Status Transition Note Modal */}
      {selectedTicket && (
        <StatusTransitionModal
          isOpen={!!pendingStatusTransition}
          ticketNumber={String(selectedTicket.number)}
          fromStatus={selectedTicket.status}
          toStatus={pendingStatusTransition?.toStatus || ''}
          requiresComment={pendingStatusTransition?.requiresComment}
          onClose={() => setPendingStatusTransition(null)}
          onConfirm={(comment, attachmentIds) =>
            executeStatusTransition(pendingStatusTransition!.toStatus, comment, attachmentIds)
          }
        />
      )}

      {/* Transfer Tier Modal */}
      {selectedTicket && (
        <TransferTierModal
          isOpen={!!pendingTier}
          ticketNumber={String(selectedTicket.number)}
          fromTier={selectedTicket.tier}
          toTier={pendingTier || ''}
          onClose={() => setPendingTier(null)}
          onConfirm={(reason, attachmentIds) => handleConfirmTierTransfer(reason, attachmentIds)}
        />
      )}

      {/* Lightbox / Fullscreen Attachment Preview Modal */}
      {previewLightbox && (() => {
        const typeInfo = getMediaType(previewLightbox.media);
        const displayName = previewLightbox.media.originalFilename || previewLightbox.media.filename || 'Attachment';

        return (
          <div
            style={{
              position: 'fixed',
              inset: 0,
              backgroundColor: 'rgba(15, 23, 42, 0.45)',
              zIndex: 3000,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              padding: '24px',
              backdropFilter: 'blur(8px)',
            }}
            onClick={() => setPreviewLightbox(null)}
          >
            <div
              style={{
                width: typeInfo.isPdf ? '1050px' : typeInfo.isAudio ? '580px' : undefined,
                maxWidth: '92vw',
                maxHeight: '92vh',
                backgroundColor: 'var(--bg-surface, #ffffff)',
                borderRadius: '14px',
                overflow: 'hidden',
                display: 'flex',
                flexDirection: 'column',
                boxShadow: '0 25px 50px -12px rgba(0,0,0,0.25)',
                border: '1px solid var(--border-subtle, #e2e8f0)',
              }}
              onClick={(e) => e.stopPropagation()}
            >
              {/* Header */}
              <div
                style={{
                  padding: '14px 20px',
                  borderBottom: '1px solid var(--border-subtle, #e2e8f0)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  backgroundColor: 'var(--bg-surface-elevated, #f8fafc)',
                  gap: '16px',
                  flexShrink: 0,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                  {typeInfo.isImage ? (
                    <ImageIcon size={18} color="#0284c7" />
                  ) : typeInfo.isPdf ? (
                    <FileText size={18} color="#ef4444" />
                  ) : typeInfo.isVideo ? (
                    <VideoIcon size={18} color="#9333ea" />
                  ) : typeInfo.isAudio ? (
                    <Music size={18} color="#d97706" />
                  ) : (
                    <Paperclip size={18} color="#64748b" />
                  )}
                  <span style={{ fontWeight: 600, fontSize: '13px', color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {displayName}
                  </span>
                  {previewLightbox.media.sizeBytes ? (
                    <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                      ({Math.round(previewLightbox.media.sizeBytes / 1024)} KB)
                    </span>
                  ) : null}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <a
                    href={previewLightbox.url}
                    target="_blank"
                    rel="noreferrer"
                    className="btn btn-secondary btn-sm"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', height: '30px', fontSize: '12px' }}
                  >
                    <ExternalLink size={13} />
                    <span className="preview-action-text-full">Open Tab</span>
                    <span className="preview-action-text-short">Open</span>
                  </a>
                  <button
                    type="button"
                    onClick={(e) => handleDownloadMedia(previewLightbox.media.id, displayName, e)}
                    className="btn btn-secondary btn-sm"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', height: '30px', fontSize: '12px' }}
                  >
                    <Download size={13} /> Download
                  </button>
                  <button
                    type="button"
                    onClick={() => setPreviewLightbox(null)}
                    className="btn btn-ghost btn-sm"
                    style={{ padding: '6px 8px', height: '30px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                  >
                    <X size={16} />
                  </button>
                </div>
              </div>

              {/* Content Body */}
              <div
                style={{
                  flex: 1,
                  overflow: 'auto',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: typeInfo.isPdf ? 0 : '24px',
                  backgroundColor: typeInfo.isVideo ? '#0b0f19' : '#f1f5f9',
                  maxHeight: 'calc(92vh - 65px)',
                }}
              >
                {typeInfo.isImage ? (
                  <img
                    src={previewLightbox.url}
                    alt={displayName}
                    style={{
                      maxWidth: '100%',
                      maxHeight: 'calc(90vh - 120px)',
                      objectFit: 'contain',
                      borderRadius: '8px',
                      boxShadow: '0 10px 25px rgba(0, 0, 0, 0.1)',
                      backgroundColor: '#ffffff',
                    }}
                  />
                ) : typeInfo.isPdf ? (
                  <object
                    data={`${previewLightbox.url}#toolbar=1`}
                    type="application/pdf"
                    style={{
                      width: '100%',
                      height: '75vh',
                      border: 'none',
                      backgroundColor: '#ffffff',
                    }}
                  >
                    {/* Fallback if browser blocks inline object */}
                    <div
                      style={{
                        height: '100%',
                        minHeight: '340px',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        padding: '40px 24px',
                        textAlign: 'center',
                        backgroundColor: '#ffffff',
                      }}
                    >
                      <div
                        style={{
                          width: '64px',
                          height: '64px',
                          borderRadius: '16px',
                          backgroundColor: '#fef2f2',
                          border: '1px solid #fecaca',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          marginBottom: '16px',
                        }}
                      >
                        <FileText size={32} color="#ef4444" />
                      </div>
                      <h3 style={{ fontSize: '16px', fontWeight: 700, color: '#0f172a', marginBottom: '6px' }}>
                        {displayName}
                      </h3>
                      <p style={{ fontSize: '13px', color: '#64748b', maxWidth: '420px', marginBottom: '20px', lineHeight: 1.5 }}>
                        Your browser's PDF viewer is ready. Click below to view the document in a clean tab or download it directly.
                      </p>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <a
                          href={previewLightbox.url}
                          target="_blank"
                          rel="noreferrer"
                          className="btn btn-primary"
                          style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '8px 16px', fontSize: '13px' }}
                        >
                          <ExternalLink size={14} />
                          <span className="preview-action-text-full">Open in New Tab</span>
                          <span className="preview-action-text-short">Open</span>
                        </a>
                        <button
                          type="button"
                          onClick={(e) => handleDownloadMedia(previewLightbox.media.id, displayName, e)}
                          className="btn btn-secondary"
                          style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '8px 16px', fontSize: '13px' }}
                        >
                          <Download size={14} /> Download PDF
                        </button>
                      </div>
                    </div>
                  </object>
                ) : typeInfo.isVideo ? (
                  <video
                    src={previewLightbox.url}
                    controls
                    autoPlay
                    style={{ maxWidth: '100%', maxHeight: '76vh', borderRadius: '4px' }}
                  />
                ) : typeInfo.isAudio ? (
                  <div style={{ padding: '36px 24px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '16px', backgroundColor: '#ffffff', borderRadius: '8px' }}>
                    <div
                      style={{
                        width: '54px',
                        height: '54px',
                        borderRadius: '14px',
                        backgroundColor: '#fef3c7',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <Music size={26} color="#d97706" />
                    </div>
                    <span style={{ fontWeight: 600, fontSize: '14px', color: 'var(--text-primary)' }}>{displayName}</span>
                    <audio controls autoPlay src={previewLightbox.url} style={{ width: '380px' }} />
                  </div>
                ) : (
                  <div
                    style={{
                      width: '480px',
                      maxWidth: '90vw',
                      padding: '40px 24px',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      backgroundColor: '#ffffff',
                      borderRadius: '8px',
                      textAlign: 'center',
                    }}
                  >
                    <div
                      style={{
                        width: '56px',
                        height: '56px',
                        borderRadius: '14px',
                        backgroundColor: '#f1f5f9',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        marginBottom: '14px',
                      }}
                    >
                      <FileText size={28} color="#64748b" />
                    </div>
                    <h3 style={{ fontSize: '15px', fontWeight: 700, color: '#0f172a', marginBottom: '6px' }}>
                      {displayName}
                    </h3>
                    <p style={{ fontSize: '13px', color: '#64748b', marginBottom: '20px' }}>
                      {previewLightbox.media.sizeBytes ? `${Math.round(previewLightbox.media.sizeBytes / 1024)} KB` : ''}
                    </p>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                      <a
                        href={previewLightbox.url}
                        target="_blank"
                        rel="noreferrer"
                        className="btn btn-primary"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '8px 16px', fontSize: '13px' }}
                      >
                        <ExternalLink size={14} />
                        <span className="preview-action-text-full">Open in New Tab</span>
                        <span className="preview-action-text-short">Open</span>
                      </a>
                      <button
                        type="button"
                        onClick={(e) => handleDownloadMedia(previewLightbox.media.id, displayName, e)}
                        className="btn btn-secondary"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '8px 16px', fontSize: '13px' }}
                      >
                        <Download size={14} /> Download
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};
