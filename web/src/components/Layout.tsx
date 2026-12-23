import React, { useState } from 'react';
import {
  AppBar, Box, Button, Chip, Divider, Drawer, IconButton, List, ListItemButton, ListItemIcon, ListItemText,
  Toolbar, Tooltip, Typography, useMediaQuery, Alert,
} from '@mui/material';
import { useTheme } from '@mui/material/styles';
import MenuIcon from '@mui/icons-material/Menu';
import DashboardIcon from '@mui/icons-material/Dashboard';
import GroupsIcon from '@mui/icons-material/Groups';
import PeopleIcon from '@mui/icons-material/People';
import BadgeIcon from '@mui/icons-material/Badge';
import EventAvailableIcon from '@mui/icons-material/EventAvailable';
import ShieldIcon from '@mui/icons-material/Shield';
import RouterIcon from '@mui/icons-material/Router';
import WarningIcon from '@mui/icons-material/Warning';
import HistoryIcon from '@mui/icons-material/History';
import SettingsIcon from '@mui/icons-material/Settings';
import LogoutIcon from '@mui/icons-material/Logout';
import ClassIcon from '@mui/icons-material/Class';
import CalendarMonthIcon from '@mui/icons-material/CalendarMonth';
import LocalLibraryIcon from '@mui/icons-material/LocalLibrary';
import DirectionsBusIcon from '@mui/icons-material/DirectionsBus';
import AssessmentIcon from '@mui/icons-material/Assessment';
import InsightsIcon from '@mui/icons-material/Insights';
import StorageIcon from '@mui/icons-material/Storage';
import CampaignIcon from '@mui/icons-material/Campaign';
import FamilyRestroomIcon from '@mui/icons-material/FamilyRestroom';
import { useAuth } from '../lib/auth';
import { useLiveStatus } from '../lib/live';
import { useApi } from '../lib/hooks';

export const NAV = [
  { route: 'dashboard', label: 'Dashboard', perm: 'dashboard.read', icon: <DashboardIcon /> },
  { route: 'crowd', label: 'Crowd & Gates', perm: 'crowd.read', icon: <GroupsIcon /> },
  { route: 'students', label: 'Students', perm: 'students.read', icon: <PeopleIcon /> },
  { route: 'cards', label: 'RFID Cards', perm: 'cards.read', icon: <BadgeIcon /> },
  { route: 'attendance', label: 'Attendance', perm: 'attendance.read', icon: <EventAvailableIcon /> },
  { route: 'classroom', label: 'Classroom', perm: 'academic.read', icon: <ClassIcon /> },
  { route: 'academic', label: 'Timetable & Rooms', perm: 'academic.read', icon: <CalendarMonthIcon /> },
  { route: 'facilities', label: 'Library & Labs', perm: 'facilities.read', icon: <LocalLibraryIcon /> },
  { route: 'transport', label: 'Transport', perm: 'transport.read', icon: <DirectionsBusIcon /> },
  { route: 'security', label: 'Security', perm: 'security.read', icon: <ShieldIcon /> },
  { route: 'devices', label: 'Devices & Gates', perm: 'devices.read', icon: <RouterIcon /> },
  { route: 'emergency', label: 'Emergency', perm: 'emergency.manage', icon: <WarningIcon /> },
  { route: 'reports', label: 'Reports', perm: 'reports.export', icon: <AssessmentIcon /> },
  { route: 'ai', label: 'AI Forecasting', perm: 'crowd.read', icon: <InsightsIcon /> },
  { route: 'announcements', label: 'Announcements', perm: 'dashboard.read', icon: <CampaignIcon /> },
  { route: 'audit', label: 'Audit Log', perm: 'audit.read', icon: <HistoryIcon /> },
  { route: 'system', label: 'System', perm: 'data.import', icon: <StorageIcon /> },
  { route: 'portal', label: 'My Children', perm: 'parent.portal', icon: <FamilyRestroomIcon /> },
  { route: 'settings', label: 'Settings & Account', perm: '', icon: <SettingsIcon /> },
];

const WIDTH = 232;

interface ActiveEmergency { emergency: { id: number; type: string; description: string | null; declaredAt: string } | null; disclaimer: string }

export function Layout({ route, go, children }: { route: string; go: (r: string) => void; children: React.ReactNode }) {
  const { user, logout, can } = useAuth();
  const live = useLiveStatus();
  const theme = useTheme();
  const wide = useMediaQuery(theme.breakpoints.up('md'));
  const [open, setOpen] = useState(false);
  const emergency = useApi<ActiveEmergency>(can('dashboard.read') ? '/emergency/active' : null,
    { refreshMs: 60_000, liveEvents: ['emergency.declared', 'emergency.closed'] });

  const nav = (
    <Box sx={{ width: WIDTH }}>
      <Toolbar>
        <Typography variant="h6" fontWeight={700} color="primary">SmartCampus</Typography>
        <Typography variant="h6" fontWeight={300} sx={{ ml: 0.5 }}>RFID</Typography>
      </Toolbar>
      <Divider />
      <List dense>
        {NAV.filter((n) => !n.perm || can(n.perm)).map((n) => (
          <ListItemButton key={n.route} selected={route === n.route} onClick={() => { go(n.route); setOpen(false); }}>
            <ListItemIcon sx={{ minWidth: 38 }}>{n.icon}</ListItemIcon>
            <ListItemText primary={n.label} />
          </ListItemButton>
        ))}
      </List>
    </Box>
  );

  const em = emergency.data?.emergency;
  return (
    <Box sx={{ display: 'flex', minHeight: '100vh', bgcolor: 'grey.50' }}>
      <AppBar position="fixed" color="inherit" elevation={0} sx={{ borderBottom: 1, borderColor: 'divider', ml: { md: `${WIDTH}px` }, width: { md: `calc(100% - ${WIDTH}px)` } }}>
        <Toolbar>
          {!wide && <IconButton edge="start" onClick={() => setOpen(true)} sx={{ mr: 1 }}><MenuIcon /></IconButton>}
          <Typography variant="subtitle1" sx={{ flexGrow: 1 }}>{NAV.find((n) => n.route === route)?.label}</Typography>
          <Tooltip title={live ? 'Receiving live updates' : 'Live updates disconnected; reconnecting'}>
            <Chip size="small" label={live ? 'Live' : 'Offline'} color={live ? 'success' : 'default'} variant="outlined" sx={{ mr: 2 }} />
          </Tooltip>
          <Box sx={{ textAlign: 'right', mr: 1, display: { xs: 'none', sm: 'block' } }}>
            <Typography variant="body2" fontWeight={600}>{user?.fullName}</Typography>
            <Typography variant="caption" color="text.secondary">{user?.roles.join(', ').replace(/_/g, ' ')}</Typography>
          </Box>
          <Tooltip title="Log out"><IconButton onClick={() => void logout()}><LogoutIcon /></IconButton></Tooltip>
        </Toolbar>
      </AppBar>
      {wide
        ? <Drawer variant="permanent" sx={{ width: WIDTH, '& .MuiDrawer-paper': { width: WIDTH, overflowX: 'hidden' } }}>{nav}</Drawer>
        : <Drawer open={open} onClose={() => setOpen(false)}>{nav}</Drawer>}
      <Box component="main" sx={{ flexGrow: 1, p: { xs: 2, md: 3 }, mt: 8, minWidth: 0 }}>
        {em && (
          <Alert severity="error" variant="filled" sx={{ mb: 2 }}
            action={can('emergency.manage') && route !== 'emergency' ? <Button color="inherit" size="small" onClick={() => go('emergency')}>Open headcount</Button> : undefined}>
            EMERGENCY ACTIVE: {em.type.toUpperCase()}{em.description ? ` — ${em.description}` : ''}. {emergency.data?.disclaimer}
          </Alert>
        )}
        {children}
      </Box>
    </Box>
  );
}
