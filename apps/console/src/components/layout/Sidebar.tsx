import React, { useState, useEffect, useCallback } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  Inbox,
  MessageSquare,
  BarChart3,
  Calendar,
  Settings,
  Shield,
  LogOut,
  Sparkles,
  Sun,
  Moon,
  Eye,
  Palette,
  Save,
  Check,
  Building2,
  User,
  Clock,
  Key,
  Webhook,
  X,
  RotateCcw,
  FileSpreadsheet,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useSocket } from '../../context/SocketContext';
import { ZohoDeskLogo } from '../common/ZohoDeskLogo';
import { Modal } from '../common/Modal';
import { ApiClient } from '../../api/client';
import {
  THEME_PRESETS,
  APPEARANCE_MODES,
  applyPrimaryTheme,
  applyAppearanceMode,
  saveAppearanceMode,
  getSavedAppearanceMode,
  type AppearanceMode,
} from '../../styles/theme-utils';
import { ApiKeysSettings } from '../settings/ApiKeysSettings';
import { WebhooksSettings } from '../settings/WebhooksSettings';
import { ComplianceSettings } from '../settings/ComplianceSettings';
import { ProfileModal } from './ProfileModal';
import { isUserScopedToTicket } from '../../utils/ticketScope';

interface SidebarProps {
  isOpen?: boolean;
  onClose?: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({ isOpen = false, onClose }) => {
  const location = useLocation();
  const { user, logout, activeBrandId, brands, reloadBrands, updatePersonalTheme } = useAuth();

  const canManageBrand =
    user?.permissions?.includes('admin:brand:manage') ||
    user?.roles?.includes('TENANT_ADMIN') ||
    user?.roles?.includes('ADMIN');

  const isAdmin =
    user?.roles?.some((r: string) => ['TENANT_ADMIN', 'ADMIN', 'PLATFORM_ADMIN', 'SUPER_ADMIN'].includes(r)) ||
    user?.permissions?.includes('admin:manage') ||
    user?.permissions?.includes('admin:brand:manage') ||
    user?.roles?.includes('ADMIN') ||
    user?.roles?.includes('TENANT_ADMIN');

  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isProfileOpen, setIsProfileOpen] = useState(false);
  const [isLogoutModalOpen, setIsLogoutModalOpen] = useState(false);
  const [logoutCountdown, setLogoutCountdown] = useState(10);
  const [activeSettingsTab, setActiveSettingsTab] = useState<
    'theme' | 'api-keys' | 'webhooks' | 'compliance'
  >('theme');
  const [saveTarget, setSaveTarget] = useState<'PERSONAL' | 'COMPANY'>('PERSONAL');

  // Real-time unread ticket & live chat counts (scoped per user)
  const { socket } = useSocket();
  const ticketStorageKey = user?.id ? `unread_ticket_ids_${user.id}` : 'unread_ticket_ids';
  const getChatViewedKey = useCallback(
    (convId: string) => (user?.id ? `chat:last_viewed:${user.id}:${convId}` : `chat:last_viewed:${convId}`),
    [user?.id]
  );

  const [unreadTicketCount, setUnreadTicketCount] = useState<number>(0);
  const [unreadChatCount, setUnreadChatCount] = useState<number>(0);

  const updateTicketCount = useCallback(() => {
    try {
      const key = user?.id ? `unread_ticket_ids_${user.id}` : 'unread_ticket_ids';
      const stored = JSON.parse(localStorage.getItem(key) || '[]');
      setUnreadTicketCount(Array.isArray(stored) ? stored.length : 0);
    } catch {
      setUnreadTicketCount(0);
    }
  }, [user?.id]);

  const updateChatCount = useCallback(async () => {
    try {
      const res = await ApiClient.get<{ conversations: any[] }>('/chat/conversations').catch(() => ({ conversations: [] }));
      const list = res?.conversations || [];
      let count = 0;
      list.forEach((c: any) => {
        // Closed chats are never unread
        if (c.status === 'CLOSED') return;

        const localViewed = localStorage.getItem(getChatViewedKey(c.id));
        const me = c.participants?.find((p: any) => p.userId === user?.id);
        const lastReadTime = localViewed
          ? new Date(localViewed).getTime()
          : me?.lastReadAt
          ? new Date(me.lastReadAt).getTime()
          : null;

        if (lastReadTime && c.lastMessageAt) {
          if (new Date(c.lastMessageAt).getTime() > lastReadTime) {
            count++;
          }
        } else if (c.status === 'QUEUED') {
          count++;
        }
      });
      setUnreadChatCount(count);
    } catch {
      // non-blocking
    }
  }, [getChatViewedKey, user?.id]);

  useEffect(() => {
    updateTicketCount();
    updateChatCount();

    const handleTicketsUpdated = () => updateTicketCount();
    const handleChatsUpdated = () => updateChatCount();

    window.addEventListener('unread_tickets_updated', handleTicketsUpdated);
    window.addEventListener('unread_chats_updated', handleChatsUpdated);
    window.addEventListener('storage', handleTicketsUpdated);

    return () => {
      window.removeEventListener('unread_tickets_updated', handleTicketsUpdated);
      window.removeEventListener('unread_chats_updated', handleChatsUpdated);
      window.removeEventListener('storage', handleTicketsUpdated);
    };
  }, [updateTicketCount, updateChatCount]);

  useEffect(() => {
    if (!socket) return;

    const handleTicketCreated = (data: any) => {
      const incoming = data?.ticket;
      if (!incoming?.id) return;
      if (!isUserScopedToTicket(incoming, user)) return;
      try {
        const key = user?.id ? `unread_ticket_ids_${user.id}` : 'unread_ticket_ids';
        const existing: string[] = JSON.parse(localStorage.getItem(key) || '[]');
        const updated = Array.from(new Set([...existing, incoming.id]));
        localStorage.setItem(key, JSON.stringify(updated));
        setUnreadTicketCount(updated.length);
        window.dispatchEvent(new Event('unread_tickets_updated'));
      } catch {}
    };

    const handleTicketCommented = (data: any) => {
      if (!data?.ticketId) return;
      try {
        const key = user?.id ? `unread_ticket_ids_${user.id}` : 'unread_ticket_ids';
        const existing: string[] = JSON.parse(localStorage.getItem(key) || '[]');
        const updated = Array.from(new Set([...existing, data.ticketId]));
        localStorage.setItem(key, JSON.stringify(updated));
        setUnreadTicketCount(updated.length);
        window.dispatchEvent(new Event('unread_tickets_updated'));
      } catch {}
    };

    const handleChatUpdated = () => {
      updateChatCount();
    };

    socket.on('ticket.created', handleTicketCreated);
    socket.on('ticket.commented', handleTicketCommented);
    socket.on('chat.inbox_updated', handleChatUpdated);
    socket.on('chat.message', handleChatUpdated);
    socket.on('chat.started', handleChatUpdated);
    socket.on('chat.accepted', handleChatUpdated);

    return () => {
      socket.off('ticket.created', handleTicketCreated);
      socket.off('ticket.commented', handleTicketCommented);
      socket.off('chat.inbox_updated', handleChatUpdated);
      socket.off('chat.message', handleChatUpdated);
      socket.off('chat.started', handleChatUpdated);
      socket.off('chat.accepted', handleChatUpdated);
    };
  }, [socket, user?.id, updateChatCount]);

  useEffect(() => {
    let timer: any;
    if (isLogoutModalOpen) {
      setLogoutCountdown(10);
      timer = setInterval(() => {
        setLogoutCountdown((prev) => {
          if (prev <= 1) {
            clearInterval(timer);
            logout();
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    }
    return () => {
      if (timer) clearInterval(timer);
    };
  }, [isLogoutModalOpen, logout]);
  const [brandThemeColor, setBrandThemeColor] = useState<string>(() => {
    const activeBrand = brands.find((b) => b.id === activeBrandId);
    return activeBrand?.primaryColor || '#2563eb';
  });
  const [personalThemeColor, setPersonalThemeColor] = useState<string>(
    () => user?.preferences?.themeColor || '#2563eb',
  );
  const [appearanceMode, setAppearanceMode] = useState<AppearanceMode>(() => getSavedAppearanceMode(user?.id));
  const [isThemeSaving, setIsThemeSaving] = useState(false);

  useEffect(() => {
    if (canManageBrand) {
      setSaveTarget('COMPANY');
    } else {
      setSaveTarget('PERSONAL');
    }
  }, [canManageBrand]);

  useEffect(() => {
    const activeBrand = brands.find((b) => b.id === activeBrandId);
    if (activeBrand?.primaryColor) {
      setBrandThemeColor(activeBrand.primaryColor);
    }
    const personalColor = user?.preferences?.themeColor;
    if (personalColor) {
      setPersonalThemeColor(personalColor);
    } else if (activeBrand?.primaryColor) {
      setPersonalThemeColor(activeBrand.primaryColor);
    }
    const savedMode = getSavedAppearanceMode(user?.id);
    setAppearanceMode(savedMode);
    applyAppearanceMode(savedMode);
  }, [isSettingsOpen, user?.preferences?.themeColor, user?.id, activeBrandId, brands]);

  const selectedThemeColor = saveTarget === 'COMPANY' ? brandThemeColor : personalThemeColor;

  const handleColorChange = (newColor: string) => {
    if (saveTarget === 'COMPANY') {
      setBrandThemeColor(newColor);
      if (!user?.preferences?.themeColor) {
        applyPrimaryTheme(newColor);
      }
    } else {
      setPersonalThemeColor(newColor);
      applyPrimaryTheme(newColor);
    }
  };

  const handleSaveTheme = async () => {
    setIsThemeSaving(true);
    try {
      if (saveTarget === 'COMPANY' && canManageBrand) {
        if (!activeBrandId) {
          alert('Please select an active brand in the top header first.');
          return;
        }
        await ApiClient.patch(`/admin/brands/${activeBrandId}`, {
          primaryColor: brandThemeColor,
          accentColor: brandThemeColor,
        });
        await reloadBrands();
      } else {
        await updatePersonalTheme(personalThemeColor);
        saveAppearanceMode(appearanceMode, user?.id);
      }
      setIsSettingsOpen(false);
    } catch (err: any) {
      alert(`Failed to save theme: ${err.message}`);
    } finally {
      setIsThemeSaving(false);
    }
  };

  const handleResetToBrandTheme = async () => {
    setIsThemeSaving(true);
    try {
      await updatePersonalTheme(null);
      setAppearanceMode('light');
      saveAppearanceMode('light', user?.id);
      const activeBrand = brands.find((b) => b.id === activeBrandId);
      if (activeBrand?.primaryColor) {
        setPersonalThemeColor(activeBrand.primaryColor);
      }
      setIsSettingsOpen(false);
    } catch (err: any) {
      alert(`Failed to reset theme: ${err.message}`);
    } finally {
      setIsThemeSaving(false);
    }
  };

  const handleCloseSettings = () => {
    setIsSettingsOpen(false);
    // Restore saved effective theme
    const personalColor = user?.preferences?.themeColor;
    if (personalColor) {
      applyPrimaryTheme(personalColor);
    } else {
      const activeBrand = brands.find((b) => b.id === activeBrandId);
      if (activeBrand?.primaryColor) {
        applyPrimaryTheme(activeBrand.primaryColor);
      }
    }
  };

  const navItems = [
    {
      title: 'Ticket Desk',
      path: '/inbox',
      icon: Inbox,
      roles: [
        'TENANT_ADMIN',
        'L1_SUPPORT',
        'L2_SUPPORT',
        'L3_SUPPORT',
        'DEV_TEAM',
        'DEVOPS_TEAM',
        'QA_TEAM',
        'GUEST_CUSTOMER',
      ],
    },
    {
      title: 'Live Chat',
      path: '/chat',
      icon: MessageSquare,
      roles: ['TENANT_ADMIN', 'L1_SUPPORT', 'L2_SUPPORT', 'L3_SUPPORT', 'DEV_TEAM', 'DEVOPS_TEAM'],
      permissions: ['chat:participate', 'chat:respond', 'chat:start'],
    },
    {
      title: 'Analytics & SLA',
      path: '/analytics',
      icon: BarChart3,
      roles: ['TENANT_ADMIN', 'L1_SUPPORT', 'L2_SUPPORT', 'L3_SUPPORT', 'DEV_TEAM', 'DEVOPS_TEAM', 'QA_TEAM'],
      permissions: ['report:view:tenant', 'report:view:own'],
    },
    {
      title: 'Shift Roster',
      path: '/roster',
      icon: Calendar,
      roles: ['TENANT_ADMIN', 'L1_SUPPORT', 'L2_SUPPORT', 'L3_SUPPORT', 'DEV_TEAM', 'DEVOPS_TEAM', 'QA_TEAM', 'ADMIN', 'PLATFORM_ADMIN'],
      permissions: ['admin:team:manage', 'report:view:tenant', 'ticket:read:tenant'],
    },
    {
      title: 'Documents Center',
      path: '/documents',
      icon: FileSpreadsheet,
      roles: ['TENANT_ADMIN', 'L1_SUPPORT', 'L2_SUPPORT', 'L3_SUPPORT', 'DEV_TEAM', 'DEVOPS_TEAM', 'QA_TEAM', 'ADMIN', 'PLATFORM_ADMIN'],
      permissions: ['ticket:read:tenant', 'report:view:tenant', 'admin:brand:manage'],
    },
    {
      title: 'Setup',
      path: '/admin',
      icon: Settings,
      roles: ['TENANT_ADMIN', 'ADMIN', 'PLATFORM_ADMIN'],
      permissions: ['admin:brand:manage', 'admin:user:manage', 'admin:team:manage', 'admin:sso:manage'],
    },
  ];

  const userRoles = user?.roles || [];
  const primaryRole = userRoles[0] || 'USER';

  return (
    <>
      <aside className={`app-sidebar${isOpen ? ' sidebar-open' : ''}`}>
        <div className="sidebar-header">
        <ZohoDeskLogo size={32} showText={true} />
        {onClose && (
          <button className="sidebar-close-btn" onClick={onClose} title="Close sidebar">
            <X size={18} />
          </button>
        )}
      </div>

      <nav className="sidebar-nav">
        <div className="nav-section-title">Support Operations</div>
        {navItems.map((item) => {
          const isTenantAdmin =
            userRoles.includes('TENANT_ADMIN') ||
            userRoles.includes('ADMIN') ||
            userRoles.includes('PLATFORM_ADMIN');

          let isAllowed = false;
          if (isTenantAdmin) {
            isAllowed = true;
          } else if (item.permissions && user?.permissions && user.permissions.length > 0) {
            isAllowed =
              item.permissions.some((p) => user.permissions!.includes(p)) ||
              item.roles.some((r) => userRoles.includes(r));
          } else {
            isAllowed = item.roles.some((r) => userRoles.includes(r));
          }
          if (!isAllowed) return null;

          const isActive = location.pathname.startsWith(item.path);
          const Icon = item.icon;
          const badgeCount =
            item.path === '/inbox'
              ? unreadTicketCount
              : item.path === '/chat'
              ? unreadChatCount
              : 0;

          return (
            <Link
              key={item.path}
              to={item.path}
              className={`nav-item ${isActive ? 'active' : ''}`}
              onClick={onClose}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                <Icon size={18} style={{ flexShrink: 0 }} />
                <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {item.title}
                </span>
              </div>
              {badgeCount > 0 && (
                <span
                  style={{
                    backgroundColor: '#ef4444',
                    color: '#ffffff',
                    fontSize: '10px',
                    fontWeight: 800,
                    height: '18px',
                    minWidth: '18px',
                    padding: '0 5px',
                    borderRadius: '10px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    lineHeight: 1,
                    boxShadow: '0 1px 3px rgba(239, 68, 68, 0.45)',
                    flexShrink: 0,
                  }}
                >
                  {badgeCount > 999 ? '999+' : badgeCount}
                </span>
              )}
            </Link>
          );
        })}
      </nav>

      <div className="sidebar-footer">
        <div
          className="user-avatar"
          onClick={() => setIsProfileOpen(true)}
          style={{ cursor: 'pointer' }}
          title="View Profile"
        >
          {user?.avatarUrl ? (
            <img
              src={user.avatarUrl}
              alt={user.fullName || 'User'}
              onError={(e) => {
                (e.target as HTMLElement).style.display = 'none';
              }}
            />
          ) : null}
          {!user?.avatarUrl && (
            user?.fullName ? user.fullName.slice(0, 2).toUpperCase() : 'AD'
          )}
        </div>
        <div
          className="user-info"
          onClick={() => setIsProfileOpen(true)}
          style={{ cursor: 'pointer' }}
          title="View Profile"
        >
          <div className="user-name">{user?.fullName || 'Support Agent'}</div>
          <div className="user-role-badge">{primaryRole.replace(/_/g, ' ')}</div>
        </div>
        <div style={{ display: 'flex', gap: '4px' }}>
          <button
            onClick={() => {
              if (!isAdmin) setActiveSettingsTab('theme');
              setIsSettingsOpen(true);
            }}
            title="Console Settings"
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--text-muted)',
              cursor: 'pointer',
              padding: '6px',
              display: 'flex',
              alignItems: 'center',
              borderRadius: 'var(--radius-sm)',
              transition: 'color 0.15s',
            }}
            onMouseEnter={(e) => (e.currentTarget.style.color = 'var(--primary)')}
            onMouseLeave={(e) => (e.currentTarget.style.color = 'var(--text-muted)')}
          >
            <Settings size={16} />
          </button>
          <button
            onClick={() => setIsLogoutModalOpen(true)}
            title="Sign out"
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--text-muted)',
              cursor: 'pointer',
              padding: '6px',
              display: 'flex',
              alignItems: 'center',
              borderRadius: 'var(--radius-sm)',
              transition: 'color 0.15s',
            }}
            onMouseEnter={(e) => (e.currentTarget.style.color = '#ef4444')}
            onMouseLeave={(e) => (e.currentTarget.style.color = 'var(--text-muted)')}
          >
            <LogOut size={16} />
          </button>
        </div>
      </div>
    </aside>

      <Modal
        isOpen={isSettingsOpen}
        onClose={handleCloseSettings}
        title="Console Settings"
        maxWidth="900px"
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', minHeight: '520px' }}>
          {/* Settings Tabs */}
          <div
            style={{
              display: 'flex',
              gap: '20px',
              borderBottom: '1px solid var(--border-subtle)',
              paddingBottom: '0px',
              overflowX: 'auto',
              marginBottom: '4px',
            }}
          >
            {[
              { id: 'theme' as const, label: 'Appearance', icon: Palette },
              ...(isAdmin
                ? [
                    { id: 'api-keys' as const, label: 'API Keys', icon: Key },
                    { id: 'webhooks' as const, label: 'Webhooks', icon: Webhook },
                    { id: 'compliance' as const, label: 'GDPR Compliance', icon: Shield },
                  ]
                : []),
            ].map((tab) => {
              const Icon = tab.icon;
              const isActive = activeSettingsTab === tab.id;
              return (
                <button
                  key={tab.id}
                  onClick={() => setActiveSettingsTab(tab.id as any)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '10px 4px',
                    fontSize: '13px',
                    fontWeight: 600,
                    color: isActive ? 'var(--primary)' : 'var(--text-secondary)',
                    border: 'none',
                    borderBottom: `3px solid ${isActive ? 'var(--primary)' : 'transparent'}`,
                    backgroundColor: 'transparent',
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                    transition: 'all 0.15s ease',
                  }}
                >
                  <Icon size={15} />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>

          {activeSettingsTab === 'theme' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
              {canManageBrand ? (
                <div
                  style={{
                    display: 'flex',
                    gap: '24px',
                    borderBottom: '1px solid var(--border-subtle)',
                    paddingBottom: '0px',
                    marginBottom: '6px',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setSaveTarget('COMPANY');
                      if (!user?.preferences?.themeColor) {
                        applyPrimaryTheme(brandThemeColor);
                      }
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      padding: '10px 4px',
                      fontSize: '13px',
                      fontWeight: 600,
                      color: saveTarget === 'COMPANY' ? 'var(--primary)' : 'var(--text-secondary)',
                      border: 'none',
                      borderBottom: `2.5px solid ${saveTarget === 'COMPANY' ? 'var(--primary)' : 'transparent'}`,
                      backgroundColor: 'transparent',
                      cursor: 'pointer',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    <Building2 size={14} />
                    <span>Brand (Global + Widget)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSaveTarget('PERSONAL');
                      applyPrimaryTheme(personalThemeColor);
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      padding: '10px 4px',
                      fontSize: '13px',
                      fontWeight: 600,
                      color: saveTarget === 'PERSONAL' ? 'var(--primary)' : 'var(--text-secondary)',
                      border: 'none',
                      borderBottom: `2.5px solid ${saveTarget === 'PERSONAL' ? 'var(--primary)' : 'transparent'}`,
                      backgroundColor: 'transparent',
                      cursor: 'pointer',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    <User size={14} />
                    <span>My Personal</span>
                  </button>
                </div>
              ) : (
                <div
                  style={{
                    padding: '10px 14px',
                    borderRadius: '8px',
                    backgroundColor: 'var(--bg-surface-elevated, #f8fafc)',
                    border: '1px solid var(--border-subtle)',
                    fontSize: '12px',
                    color: 'var(--text-secondary)',
                    lineHeight: 1.5,
                  }}
                >
                  🎨 <strong>Personal Appearance:</strong> Select your personal theme accent. Company-wide branding is managed by Tenant Admins.
                </div>
              )}

              {saveTarget === 'PERSONAL' && (
                <div
                  style={{
                    marginBottom: '16px',
                    padding: '12px 14px',
                    borderRadius: '10px',
                    border: '1px solid var(--border-subtle)',
                    backgroundColor: 'var(--bg-surface-elevated)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '12px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                      <div
                        style={{
                          width: '32px',
                          height: '32px',
                          borderRadius: '8px',
                          backgroundColor: 'var(--primary-surface)',
                          color: 'var(--primary)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        {appearanceMode === 'light' ? <Sun size={16} /> : <Moon size={16} />}
                      </div>
                      <div>
                        <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-primary)' }}>
                          Display Mode
                        </div>
                        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                          {appearanceMode === 'light'
                            ? 'Daytime light mode'
                            : 'Night shift eye-care active'}
                        </div>
                      </div>
                    </div>

                    <div
                      style={{
                        display: 'inline-flex',
                        padding: '3px',
                        borderRadius: '8px',
                        backgroundColor: 'var(--bg-app)',
                        border: '1px solid var(--border-subtle)',
                        gap: '2px',
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setAppearanceMode('light');
                          applyAppearanceMode('light');
                        }}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                          padding: '5px 10px',
                          borderRadius: '6px',
                          border: 'none',
                          cursor: 'pointer',
                          fontSize: '12px',
                          fontWeight: 600,
                          backgroundColor: appearanceMode === 'light' ? 'var(--bg-surface)' : 'transparent',
                          color: appearanceMode === 'light' ? 'var(--primary)' : 'var(--text-muted)',
                          boxShadow: appearanceMode === 'light' ? 'var(--shadow-sm)' : 'none',
                        }}
                      >
                        <Sun size={13} />
                        <span>Day</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const nextNight: AppearanceMode =
                            appearanceMode === 'light' ? 'slate-dark' : appearanceMode;
                          setAppearanceMode(nextNight);
                          applyAppearanceMode(nextNight);
                        }}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                          padding: '5px 10px',
                          borderRadius: '6px',
                          border: 'none',
                          cursor: 'pointer',
                          fontSize: '12px',
                          fontWeight: 600,
                          backgroundColor: appearanceMode !== 'light' ? 'var(--bg-surface)' : 'transparent',
                          color: appearanceMode !== 'light' ? 'var(--primary)' : 'var(--text-muted)',
                          boxShadow: appearanceMode !== 'light' ? 'var(--shadow-sm)' : 'none',
                        }}
                      >
                        <Moon size={13} />
                        <span>Night</span>
                      </button>
                    </div>
                  </div>

                  {appearanceMode !== 'light' && (
                    <div
                      style={{
                        marginTop: '12px',
                        paddingTop: '12px',
                        borderTop: '1px solid var(--border-subtle)',
                        display: 'grid',
                        gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                        gap: '8px',
                      }}
                    >
                      {APPEARANCE_MODES.filter((m) => m.id !== 'light').map((mode) => {
                        const isModeSelected = appearanceMode === mode.id;
                        const ModeIcon =
                          mode.id === 'warm-night' ? Eye : mode.id === 'oled-dark' ? Sparkles : Moon;
                        return (
                          <button
                            key={mode.id}
                            type="button"
                            onClick={() => {
                              setAppearanceMode(mode.id);
                              applyAppearanceMode(mode.id);
                            }}
                            style={{
                              display: 'flex',
                              flexDirection: 'column',
                              alignItems: 'flex-start',
                              gap: '6px',
                              padding: '10px 11px',
                              borderRadius: '8px',
                              border: `1.5px solid ${isModeSelected ? 'var(--primary)' : 'var(--border-subtle)'}`,
                              backgroundColor: isModeSelected ? 'var(--primary-surface)' : 'var(--bg-surface)',
                              cursor: 'pointer',
                              textAlign: 'left',
                              transition: 'all 0.15s ease',
                              width: '100%',
                            }}
                          >
                            <div
                              style={{
                                width: '100%',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                              }}
                            >
                              <div
                                style={{
                                  width: '24px',
                                  height: '24px',
                                  borderRadius: '6px',
                                  backgroundColor: mode.surfacePreview,
                                  border: `1px solid ${mode.textPreview}33`,
                                  color: mode.textPreview,
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                }}
                              >
                                <ModeIcon size={13} />
                              </div>
                              {isModeSelected && <Check size={13} style={{ color: 'var(--primary)' }} />}
                            </div>
                            <div>
                              <div
                                style={{
                                  fontSize: '12px',
                                  fontWeight: 600,
                                  color: isModeSelected ? 'var(--primary)' : 'var(--text-primary)',
                                }}
                              >
                                {mode.name}
                              </div>
                              <div style={{ fontSize: '10.5px', color: 'var(--text-muted)' }}>
                                {mode.subtitle}
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              <div>
                <label
                  style={{
                    display: 'block',
                    fontSize: '12px',
                    fontWeight: 600,
                    color: 'var(--text-secondary)',
                    marginBottom: '12px',
                  }}
                >
                  {saveTarget === 'COMPANY' ? 'Choose Brand Theme Preset (Applies to all users & widget):' : 'Choose Personal Accent Color (Applies to your console only):'}
                </label>
                <div
                  className="settings-theme-presets-grid"
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
                    gap: '12px',
                  }}
                >
                  {THEME_PRESETS.map((preset) => {
                    const isSelected =
                      selectedThemeColor.toLowerCase() === preset.hex.toLowerCase();
                    return (
                      <button
                        key={preset.name}
                        onClick={() => handleColorChange(preset.hex)}
                        className="settings-theme-preset-btn"
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '12px',
                          padding: '12px 14px',
                          borderRadius: 'var(--radius-md)',
                          border: `2px solid ${isSelected ? preset.hex : 'var(--border-subtle)'}`,
                          backgroundColor: isSelected ? preset.surface : 'var(--bg-surface)',
                          cursor: 'pointer',
                          textAlign: 'left',
                          transition: 'all 0.15s ease',
                          width: '100%',
                        }}
                      >
                        <div
                          className="theme-preset-disc"
                          style={{
                            width: '24px',
                            height: '24px',
                            borderRadius: '50%',
                            backgroundColor: preset.hex,
                            flexShrink: 0,
                            boxShadow: '0 2px 4px rgba(0,0,0,0.1)',
                          }}
                        />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                            }}
                          >
                            <span
                              className="theme-preset-name"
                              style={{
                                fontSize: '13px',
                                fontWeight: 600,
                                color: isSelected ? preset.hex : 'var(--text-primary)',
                                whiteSpace: 'nowrap',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {preset.name}
                            </span>
                            {isSelected && <Check size={14} style={{ color: preset.hex, flexShrink: 0 }} />}
                          </div>
                          <div className="theme-preset-hex" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                            {preset.hex}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div
                className="settings-theme-custom-row"
                style={{
                  paddingTop: '16px',
                  borderTop: '1px solid var(--border-subtle)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'flex-end',
                  gap: '14px',
                }}
              >
                <div>
                  <label
                    style={{
                      display: 'block',
                      fontSize: '12px',
                      fontWeight: 600,
                      color: 'var(--text-secondary)',
                      marginBottom: '6px',
                    }}
                  >
                    Or Pick a Custom HEX Color:
                  </label>
                  <div className="settings-theme-custom-inputs" style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <input
                      type="color"
                      value={selectedThemeColor}
                      onChange={(e) => handleColorChange(e.target.value)}
                      style={{
                        width: '40px',
                        height: '36px',
                        border: 'none',
                        borderRadius: 'var(--radius-md)',
                        cursor: 'pointer',
                      }}
                    />
                    <input
                      type="text"
                      value={selectedThemeColor}
                      onChange={(e) => {
                        const v = e.target.value;
                        if (saveTarget === 'COMPANY') {
                          setBrandThemeColor(v);
                        } else {
                          setPersonalThemeColor(v);
                        }
                        if (/^#[0-9A-F]{6}$/i.test(v)) {
                          handleColorChange(v);
                        }
                      }}
                      style={{
                        padding: '8px 12px',
                        borderRadius: 'var(--radius-md)',
                        border: '1px solid var(--border-medium)',
                        fontSize: '13px',
                        width: '120px',
                        color: 'var(--text-primary)',
                        backgroundColor: 'var(--bg-input)',
                      }}
                    />
                  </div>
                </div>

                <div className="settings-theme-actions-row" style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                  {saveTarget === 'PERSONAL' && user?.preferences?.themeColor && (
                    <button
                      onClick={handleResetToBrandTheme}
                      disabled={isThemeSaving}
                      className="btn btn-secondary"
                      title="Reset to Company Brand Theme"
                      style={{ display: 'flex', alignItems: 'center', gap: '5px' }}
                    >
                      <RotateCcw size={13} />
                      <span className="save-theme-text-full">Reset to Brand Default</span>
                      <span className="save-theme-text-short">Reset</span>
                    </button>
                  )}
                  <button
                    onClick={handleSaveTheme}
                    disabled={isThemeSaving}
                    className="btn btn-primary"
                    style={{ display: 'flex', alignItems: 'center', gap: '6px' }}
                  >
                    <Save size={14} />
                    <span className="save-theme-text-full">
                      {isThemeSaving ? 'Saving...' : saveTarget === 'COMPANY' ? 'Save Brand Theme' : 'Save Personal Theme'}
                    </span>
                    <span className="save-theme-text-short">
                      {isThemeSaving ? 'Saving...' : 'Save Theme'}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {isAdmin && activeSettingsTab === 'api-keys' && <ApiKeysSettings />}
          {isAdmin && activeSettingsTab === 'webhooks' && <WebhooksSettings />}
          {isAdmin && activeSettingsTab === 'compliance' && <ComplianceSettings />}
        </div>
      </Modal>

      <ProfileModal
        isOpen={isProfileOpen}
        onClose={() => setIsProfileOpen(false)}
      />

      <Modal
        isOpen={isLogoutModalOpen}
        onClose={() => setIsLogoutModalOpen(false)}
        title="Sign Out Confirmation"
        maxWidth="420px"
      >
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center', padding: '12px 8px 4px', gap: '16px' }}>
          <div
            style={{
              width: '56px',
              height: '56px',
              borderRadius: '50%',
              backgroundColor: '#fee2e2',
              color: '#ef4444',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              boxShadow: '0 4px 12px rgba(239, 68, 68, 0.15)',
            }}
          >
            <LogOut size={26} />
          </div>

          <div>
            <h3 style={{ fontSize: '17px', fontWeight: 700, color: 'var(--text-primary)', margin: '0 0 6px' }}>
              Are you sure you want to sign out?
            </h3>
            <p style={{ fontSize: '13px', color: 'var(--text-muted)', margin: 0, lineHeight: 1.5 }}>
              You will be signed out of your workspace session and returned to the sign-in screen.
            </p>
          </div>

          {/* 10-second reverse countdown badge */}
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '6px 14px',
              borderRadius: '20px',
              backgroundColor: 'var(--bg-surface-elevated, #f1f5f9)',
              border: '1px solid var(--border-subtle, #e2e8f0)',
              fontSize: '12px',
              fontWeight: 600,
              color: 'var(--text-secondary, #475569)',
            }}
          >
            <Clock size={13} style={{ color: '#ef4444' }} />
            <span>Auto signing out in <strong style={{ color: '#ef4444' }}>{logoutCountdown}s</strong>...</span>
          </div>

          <div style={{ display: 'flex', gap: '10px', width: '100%', marginTop: '8px' }}>
            <button
              type="button"
              onClick={() => setIsLogoutModalOpen(false)}
              className="btn btn-secondary"
              style={{ flex: 1, height: '40px', fontWeight: 600 }}
            >
              Stay Signed In
            </button>
            <button
              type="button"
              onClick={logout}
              className="btn btn-primary"
              style={{ flex: 1, height: '40px', backgroundColor: '#ef4444', borderColor: '#ef4444', color: '#ffffff', fontWeight: 600 }}
            >
              Sign Out Now
            </button>
          </div>
        </div>
      </Modal>
    </>
  );
};
