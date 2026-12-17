'use client';

import { useState, useEffect, useCallback } from 'react';
import { TrustedPostersSettings } from '../../components/TrustedPostersSettings';
import Link from 'next/link';
import { useSession } from 'next-auth/react';
import { ImageWithFallback } from '../../utils/imageProxy';
import { useNotification } from '../../contexts/NotificationContext';
import { useConfirm } from '../../contexts/ConfirmContext';

interface AdminStats {
  totalUsers: number;
  totalTrackedGames: number;
  activeUsers: number;
  totalUpdates: number;
  newUsersThisWeek: number;
}

interface RecentUser {
  id: string;
  name: string;
  email: string;
  createdAt: string;
}

interface TopGame {
  title: string;
  trackingCount: number;
  source: string;
  image?: string;
}

interface User {
  _id: string;
  name: string;
  email: string;
  createdAt: string;
  trackedGamesCount: number;
  lastActivity?: string;
}

interface AdminTrackedGame {
  _id: string;
  gameId: string;
  title: string;
  originalTitle: string;
  source: string;
  image?: string;
  steamVerified: boolean;
  steamAppId?: number;
  steamName?: string;
  buildNumberVerified?: boolean;
  currentBuildNumber?: string;
  buildNumberSource?: string;
  versionNumberVerified?: boolean;
  currentVersionNumber?: string;
  versionNumberSource?: string;
  dateAdded: string;
  updateHistoryCount: number;
  user: {
    _id: string;
    name: string;
    email: string;
  };
  isActive: boolean;
}

export default function AdminDashboard() {
  const { status } = useSession();
  const { showSuccess, showError } = useNotification();
  const { confirm } = useConfirm();
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [recentUsers, setRecentUsers] = useState<RecentUser[]>([]);
  const [topGames, setTopGames] = useState<TopGame[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [trackedGames, setTrackedGames] = useState<AdminTrackedGame[]>([]);
  const [gamesPagination, setGamesPagination] = useState({
    currentPage: 1,
    totalPages: 1,
    totalGames: 0,
    hasNextPage: false,
    hasPreviousPage: false
  });
  const [gamesFilter, setGamesFilter] = useState({
    search: '',
    source: '',
    steamVerified: ''
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [activeTab, setActiveTab] = useState<'overview' | 'users' | 'games' | 'settings'>('games');
  const [editingGameId, setEditingGameId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [editingField, setEditingField] = useState<'title' | 'originalTitle'>('title');

  useEffect(() => {
    if (status === 'authenticated') {
      if (activeTab === 'games') {
        // loadTrackedGames will be called via the second useEffect
      }
    }
  }, [status, activeTab]);

  // Load tracked games when filter changes
  useEffect(() => {
    if (activeTab === 'games') {
      loadTrackedGames(1); // Reset to page 1 on filter change
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gamesFilter, activeTab]);

  const loadAdminData = async () => {
    try {
      setLoading(true);
      const response = await fetch('/api/admin/stats');
      
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      
      const data = await response.json();
      setStats(data.stats);
      setRecentUsers(data.recentUsers);
      setTopGames(data.topTrackedGames);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load admin data');
    } finally {
      setLoading(false);
    }
  };

  const loadUsers = async () => {
    try {
      const response = await fetch('/api/admin/users');
      if (!response.ok) throw new Error('Failed to load users');
      
      const data = await response.json();
      setUsers(data.users);
    } catch (err) {
      console.error('Failed to load users:', err);
    }
  };

  const loadTrackedGames = useCallback(async (page: number = 1) => {
    try {
      const params = new URLSearchParams({
        page: page.toString(),
        limit: '20',
        ...(gamesFilter.search && { search: gamesFilter.search }),
        ...(gamesFilter.source && { source: gamesFilter.source }),
        ...(gamesFilter.steamVerified && { steamVerified: gamesFilter.steamVerified })
      });

      const response = await fetch(`/api/admin/games?${params}`);
      if (!response.ok) throw new Error('Failed to load tracked games');
      
      const data = await response.json();
      setTrackedGames(data.games);
      setGamesPagination(data.pagination);
    } catch (err) {
      console.error('Failed to load tracked games:', err);
      setError(err instanceof Error ? err.message : 'Failed to load tracked games');
    }
  }, [gamesFilter]);

  const startEditingTitle = (gameId: string, currentTitle: string, field: 'title' | 'originalTitle' = 'title') => {
    setEditingGameId(gameId);
    setEditingTitle(currentTitle);
    setEditingField(field);
  };

  const cancelEditingTitle = () => {
    setEditingGameId(null);
    setEditingTitle('');
    setEditingField('title');
  };

  const saveEditedTitle = async (gameId: string) => {
    if (!editingTitle.trim()) return;
    
    try {
      const response = await fetch(`/api/admin/games/${gameId}/title`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ 
          [editingField]: editingTitle.trim() 
        }),
      });

      if (!response.ok) throw new Error('Failed to update game title');

      // Update the game in the local state
      setTrackedGames(prev => 
        prev.map(game => 
          game._id === gameId ? { 
            ...game, 
            [editingField]: editingTitle.trim() 
          } : game
        )
      );
      
      setEditingGameId(null);
      setEditingTitle('');
      setEditingField('title');
      
      showSuccess('Title Updated', `Game ${editingField} has been updated successfully.`);
    } catch (err) {
      showError('Failed to Update Title', err instanceof Error ? err.message : 'An unexpected error occurred.');
    }
  };

  const handleDeleteUser = async (userId: string, userName: string) => {
    const confirmed = await confirm(
      'Delete User',
      `Are you sure you want to delete user "${userName}" and all their tracked games? This action cannot be undone.`,
      { 
        confirmText: 'Delete', 
        cancelText: 'Cancel', 
        type: 'danger' 
      }
    );

    if (!confirmed) {
      return;
    }

    try {
      const response = await fetch(`/api/admin/users?userId=${userId}`, {
        method: 'DELETE'
      });

      if (!response.ok) throw new Error('Failed to delete user');

      showSuccess('User Deleted', `User "${userName}" and all associated data has been deleted.`);

      // Reload users and stats
      loadUsers();
      loadAdminData();
    } catch (err) {
      showError('Failed to Delete User', err instanceof Error ? err.message : 'An unexpected error occurred.');
    }
  };

  const handleDeleteTrackedGame = async (gameObjectId: string, gameTitle: string, userName: string) => {
    const confirmed = await confirm(
      'Delete Tracked Game',
      `Are you sure you want to remove "${gameTitle}" from ${userName}'s tracking list? This action cannot be undone.`,
      { 
        confirmText: 'Delete', 
        cancelText: 'Cancel', 
        type: 'danger' 
      }
    );

    if (!confirmed) {
      return;
    }

    try {
      const response = await fetch(`/api/admin/games?gameObjectId=${gameObjectId}`, {
        method: 'DELETE'
      });

      if (!response.ok) throw new Error('Failed to delete tracked game');

      showSuccess('Game Removed', `"${gameTitle}" has been removed from tracking.`);

      // Reload games and stats
      loadTrackedGames(gamesPagination.currentPage);
      loadAdminData();
    } catch (err) {
      showError('Failed to Delete Game', err instanceof Error ? err.message : 'An unexpected error occurred.');
    }
  };

  const handleGamesFilterChange = (filterType: 'search' | 'source' | 'steamVerified', value: string) => {
    const newFilter = { ...gamesFilter, [filterType]: value };
    setGamesFilter(newFilter);
    // Reset to page 1 when filter changes
    loadTrackedGames(1);
  };

  if (status === 'loading') {
    return <div className="min-h-screen bg-hero flex items-center justify-center">
      <div className="text-center">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary-500 mx-auto mb-4"></div>
        <p className="text-slate-600 dark:text-slate-400">Loading...</p>
      </div>
    </div>;
  }

  if (status !== 'authenticated') {
    return <div className="min-h-screen bg-hero flex items-center justify-center">
      <div className="text-center">
        <h1 className="text-2xl font-bold text-slate-900 dark:text-white mb-4">Admin Access Required</h1>
        <Link href="/auth/signin" className="text-primary-600 dark:text-primary-400 hover:underline">
          Please sign in to access the admin dashboard
        </Link>
      </div>
    </div>;
  }

  return (
    <>
      <div className="min-h-screen bg-hero px-4 pt-4 pb-24 sm:px-6 sm:pt-6 md:pb-8">
        <div className="max-w-7xl mx-auto">
          {/* Header */}
          <div className="mb-5">
            <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-slate-900 dark:text-white">Maintenance</h1>
            <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">Inspect and repair shared library metadata</p>
          </div>

        {/* Section chips */}
        <div className="flex flex-wrap gap-2 mb-6" role="tablist" aria-label="Maintenance sections">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'games'}
            onClick={() => setActiveTab('games')}
            className={`chip ${activeTab === 'games' ? 'chip-active' : ''}`}
          >
            Games
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'settings'}
            onClick={() => setActiveTab('settings')}
            className={`chip ${activeTab === 'settings' ? 'chip-active' : ''}`}
          >
            Settings
          </button>
        </div>

        {/* Content */}
        {error && (
          <div className="mb-6 p-4 bg-red-50 dark:bg-red-950/40 border border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 rounded-xl text-sm">
            {error}
          </div>
        )}

        {loading && (
          <div className="text-center py-8">
            <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-primary-500"></div>
            <p className="mt-2 text-slate-600 dark:text-slate-400">Loading admin data...</p>
          </div>
        )}

        {!loading && (
          <>
            {/* Overview Tab */}
            {activeTab === 'overview' && stats && (
              <div className="space-y-6">
                {/* Stats Grid */}
                <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
                  <div className="game-card p-4">
                    <div className="text-2xl font-bold text-blue-600 dark:text-blue-400">{stats.totalUsers}</div>
                    <div className="text-sm text-slate-600 dark:text-slate-400">Total Users</div>
                  </div>
                  <div className="game-card p-4">
                    <div className="text-2xl font-bold text-green-600 dark:text-green-400">{stats.activeUsers}</div>
                    <div className="text-sm text-slate-600 dark:text-slate-400">Active Users</div>
                  </div>
                  <div className="game-card p-4">
                    <div className="text-2xl font-bold text-purple-600 dark:text-purple-400">{stats.totalTrackedGames}</div>
                    <div className="text-sm text-slate-600 dark:text-slate-400">Tracked Games</div>
                  </div>
                  <div className="game-card p-4">
                    <div className="text-2xl font-bold text-orange-600 dark:text-orange-400">{stats.totalUpdates}</div>
                    <div className="text-sm text-slate-600 dark:text-slate-400">Total Updates</div>
                  </div>
                  <div className="game-card p-4">
                    <div className="text-2xl font-bold text-indigo-600 dark:text-indigo-400">{stats.newUsersThisWeek}</div>
                    <div className="text-sm text-slate-600 dark:text-slate-400">New This Week</div>
                  </div>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                  {/* Recent Users */}
                  <div className="game-card p-6">
                    <h3 className="text-lg font-semibold text-slate-900 dark:text-white mb-4">Recent Users</h3>
                    <div className="space-y-3">
                      {recentUsers.map((user) => (
                        <div key={user.id} className="flex items-center justify-between py-2 border-b border-slate-200 dark:border-slate-700 last:border-b-0">
                          <div>
                            <div className="font-medium text-slate-900 dark:text-white">{user.name}</div>
                            <div className="text-sm text-slate-500 dark:text-slate-400">{user.email}</div>
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400">
                            {new Date(user.createdAt).toLocaleDateString()}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Top Tracked Games */}
                  <div className="game-card p-6">
                    <h3 className="text-lg font-semibold text-slate-900 dark:text-white mb-4">Most Tracked Games</h3>
                    <div className="space-y-3">
                      {topGames.map((game, index) => (
                        <div key={game.title} className="flex items-center gap-3 py-2">
                          <div className="w-8 h-8 bg-slate-200 dark:bg-slate-700 rounded-lg flex items-center justify-center text-sm font-bold">
                            {index + 1}
                          </div>
                          {game.image && (
                            <ImageWithFallback
                              src={game.image} 
                              alt={game.title}
                              width={32}
                              height={32}
                              className="w-8 h-8 object-cover rounded"
                            />
                          )}
                          <div className="flex-1 min-w-0">
                            <div className="font-medium text-slate-900 dark:text-white truncate">{game.title}</div>
                            <div className="text-sm text-slate-500 dark:text-slate-400">{game.source}</div>
                          </div>
                          <div className="text-sm font-medium text-blue-600 dark:text-blue-400">
                            {game.trackingCount} users
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Users Tab */}
            {activeTab === 'users' && (
              <div className="space-y-6">
                {/* Create User Form */}
                <div className="game-card overflow-hidden">
                  <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-700">
                    <h3 className="text-lg font-semibold text-slate-900 dark:text-white">Create New User</h3>
                    <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">Add a new user account (public registration is disabled)</p>
                  </div>
                  <form onSubmit={async (e) => {
                    e.preventDefault();
                    const formData = new FormData(e.currentTarget);
                    const userData = {
                      name: formData.get('name') as string,
                      email: formData.get('email') as string,
                      username: formData.get('username') as string || undefined,
                      password: formData.get('password') as string,
                      role: formData.get('role') as string,
                    };

                    try {
                      const response = await fetch('/api/admin/users', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(userData),
                      });

                      if (!response.ok) {
                        const error = await response.json();
                        throw new Error(error.error || 'Failed to create user');
                      }

                      const result = await response.json();
                      showSuccess('User Created', `User "${result.user.name}" has been created successfully.`);
                      e.currentTarget.reset();
                      loadUsers();
                      loadAdminData();
                    } catch (err) {
                      showError('Failed to Create User', err instanceof Error ? err.message : 'An unexpected error occurred.');
                    }
                  }} className="p-6">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div>
                        <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                          Full Name *
                        </label>
                        <input
                          type="text"
                          name="name"
                          required
                          className="input-glass w-full min-h-[44px] px-3 py-2 text-sm text-slate-900 dark:text-white"
                          placeholder="John Doe"
                        />
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                          Email *
                        </label>
                        <input
                          type="email"
                          name="email"
                          required
                          className="input-glass w-full min-h-[44px] px-3 py-2 text-sm text-slate-900 dark:text-white"
                          placeholder="john@example.com"
                        />
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                          Username (optional)
                        </label>
                        <input
                          type="text"
                          name="username"
                          className="input-glass w-full min-h-[44px] px-3 py-2 text-sm text-slate-900 dark:text-white"
                          placeholder="johndoe"
                        />
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                          Password *
                        </label>
                        <input
                          type="password"
                          name="password"
                          required
                          minLength={6}
                          className="input-glass w-full min-h-[44px] px-3 py-2 text-sm text-slate-900 dark:text-white"
                          placeholder="Minimum 6 characters"
                        />
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                          Role
                        </label>
                        <div className="flex gap-1.5">
                          {[['user', 'User'], ['admin', 'Admin']].map(([val, label]) => (
                            <label
                              key={val}
                              className="chip flex-1 justify-center cursor-pointer has-[:checked]:bg-primary-500 has-[:checked]:text-white has-[:checked]:border-primary-500"
                            >
                              <input type="radio" name="role" value={val} defaultChecked={val === 'user'} className="sr-only" />
                              {label}
                            </label>
                          ))}
                        </div>
                      </div>
                      <div className="flex items-end">
                        <button
                          type="submit"
                          className="btn-primary w-full min-h-[44px] text-sm"
                        >
                          Create User
                        </button>
                      </div>
                    </div>
                  </form>
                </div>

                {/* Users List */}
                <div className="game-card overflow-hidden">
                  <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-700">
                    <h3 className="text-lg font-semibold text-slate-900 dark:text-white">User Management</h3>
                  </div>
                <div className="overflow-x-auto">
                  <table className="min-w-full divide-y divide-slate-200 dark:divide-slate-700">
                    <thead className="bg-slate-50 dark:bg-slate-900/40">
                      <tr>
                        <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-300 uppercase tracking-wider">User</th>
                        <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-300 uppercase tracking-wider">Tracked Games</th>
                        <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-300 uppercase tracking-wider">Joined</th>
                        <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-300 uppercase tracking-wider">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-700/70">
                      {users.map((user) => (
                        <tr key={user._id}>
                          <td className="px-6 py-4 whitespace-nowrap">
                            <div>
                              <div className="text-sm font-medium text-slate-900 dark:text-white">{user.name}</div>
                              <div className="text-sm text-slate-500 dark:text-slate-400">{user.email}</div>
                            </div>
                          </td>
                          <td className="px-6 py-4 whitespace-nowrap text-sm text-slate-900 dark:text-white">
                            {user.trackedGamesCount}
                          </td>
                          <td className="px-6 py-4 whitespace-nowrap text-sm text-slate-500 dark:text-slate-400">
                            {new Date(user.createdAt).toLocaleDateString()}
                          </td>
                          <td className="px-6 py-4 whitespace-nowrap text-sm font-medium">
                            <button
                              onClick={() => handleDeleteUser(user._id, user.name)}
                              className="text-red-600 hover:text-red-900 dark:text-red-400 dark:hover:text-red-300"
                            >
                              Delete
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
              </div>
            )}

            {/* Games Tab */}
            {activeTab === 'games' && (
              <div className="space-y-6">
                {/* Filters */}
                <div className="game-card p-6">
                  <h3 className="text-lg font-semibold text-slate-900 dark:text-white mb-4">Filter Games</h3>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div>
                      <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Search
                      </label>
                      <input
                        type="text"
                        placeholder="Search by title..."
                        value={gamesFilter.search}
                        onChange={(e) => handleGamesFilterChange('search', e.target.value)}
                        className="input-glass w-full min-h-[44px] px-3 py-2 text-sm text-slate-900 dark:text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Source
                      </label>
                      <div className="flex flex-wrap gap-1.5">
                        {[['', 'All'], ['SkidrowReloaded', 'Skidrow'], ['FreeGOGPCGames', 'FreeGOG'], ['SteamRip', 'SteamRip'], ['ReloadedSteam', 'Reloaded'], ['SteamUnderground', 'Underground'], ['DODI-Repacks', 'DODI']].map(([val, label]) => (
                          <button
                            type="button"
                            key={val}
                            onClick={() => handleGamesFilterChange('source', val)}
                            className={`chip ${
                              gamesFilter.source === val
                                ? 'chip-active' : ''}`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Steam Verification
                      </label>
                      <div className="flex gap-1.5">
                        {[['', 'All'], ['true', 'Verified'], ['false', 'Unverified']].map(([val, label]) => (
                          <button
                            type="button"
                            key={val}
                            onClick={() => handleGamesFilterChange('steamVerified', val)}
                            className={`chip ${
                              gamesFilter.steamVerified === val
                                ? 'chip-active' : ''}`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Games Table */}
                <div className="game-card overflow-hidden">
                  <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-700">
                    <div className="flex justify-between items-center">
                      <h3 className="text-lg font-semibold text-slate-900 dark:text-white">
                        Tracked Games ({gamesPagination.totalGames})
                      </h3>
                    </div>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="min-w-full divide-y divide-slate-200 dark:divide-slate-700">
                      <thead className="bg-slate-50 dark:bg-slate-900/40">
                        <tr>
                          <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-300 uppercase tracking-wider">Game</th>
                          <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-300 uppercase tracking-wider">User</th>
                          <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-300 uppercase tracking-wider">Source</th>
                          <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-300 uppercase tracking-wider">Steam</th>
                          <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-300 uppercase tracking-wider">Version Info</th>
                          <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-300 uppercase tracking-wider">Updates</th>
                          <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-300 uppercase tracking-wider">Added</th>
                          <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-300 uppercase tracking-wider">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 dark:divide-slate-700/70">
                        {trackedGames.map((game) => (
                          <tr key={game._id} className="group hover:bg-slate-50 dark:hover:bg-slate-700/30 transition-colors">
                            <td className="px-6 py-4">
                              <div className="flex items-center gap-3">
                                {game.image && (
                                  <ImageWithFallback
                                    src={game.image}
                                    alt={game.title}
                                    width={40}
                                    height={40}
                                    className="w-10 h-10 object-cover rounded-lg"
                                  />
                                )}
                                <div className="min-w-0 flex-1">
                                  {editingGameId === game._id ? (
                                    <div className="space-y-2">
                                      <div className="flex items-center gap-2">
                                        <input
                                          type="text"
                                          value={editingTitle}
                                          onChange={(e) => setEditingTitle(e.target.value)}
                                          className="input-glass flex-1 min-h-[36px] text-sm px-2 py-1 text-slate-900 dark:text-white"
                                          onKeyDown={(e) => {
                                            if (e.key === 'Enter') {
                                              saveEditedTitle(game._id);
                                            } else if (e.key === 'Escape') {
                                              cancelEditingTitle();
                                            }
                                          }}
                                          autoFocus
                                        />
                                        <button
                                          onClick={() => saveEditedTitle(game._id)}
                                          className="text-green-600 hover:text-green-800 dark:text-green-400 dark:hover:text-green-300"
                                          title="Save"
                                          aria-label="Save title"
                                        >
                                          ✓
                                        </button>
                                        <button
                                          onClick={cancelEditingTitle}
                                          className="text-red-600 hover:text-red-800 dark:text-red-400 dark:hover:text-red-300"
                                          title="Cancel"
                                          aria-label="Cancel editing"
                                        >
                                          ✕
                                        </button>
                                      </div>
                                      <div className="text-xs text-slate-500 dark:text-slate-400">
                                        Editing: {editingField === 'title' ? 'Clean Title' : 'Original Title'}
                                      </div>
                                    </div>
                                  ) : (
                                    <div className="space-y-1">
                                      <div className="flex items-center gap-2">
                                        <div className="text-sm font-medium text-slate-900 dark:text-white truncate">
                                          {game.title}
                                        </div>
                                        <button
                                          onClick={() => startEditingTitle(game._id, game.title, 'title')}
                                          className="text-blue-600 hover:text-blue-800 dark:text-blue-400 dark:hover:text-blue-300 p-1 rounded-md sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100 transition-opacity"
                                          title="Edit clean title"
                                          aria-label="Edit clean title"
                                        >
                                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></svg>
                                        </button>
                                        <span className="text-xs text-slate-400">clean</span>
                                      </div>
                                      {game.originalTitle && game.originalTitle !== game.title && (
                                        <div className="flex items-center gap-2">
                                          <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                                            {game.originalTitle}
                                          </div>
                                          <button
                                            onClick={() => startEditingTitle(game._id, game.originalTitle, 'originalTitle')}
                                            className="text-purple-600 hover:text-purple-800 dark:text-purple-400 dark:hover:text-purple-300 p-1 rounded-md sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100 transition-opacity"
                                            title="Edit original title"
                                            aria-label="Edit original title"
                                          >
                                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></svg>
                                          </button>
                                          <span className="text-xs text-slate-400">original</span>
                                        </div>
                                      )}
                                    </div>
                                  )}
                                </div>
                              </div>
                            </td>
                            <td className="px-6 py-4">
                              <div>
                                <div className="text-sm font-medium text-slate-900 dark:text-white">
                                  {game.user.name}
                                </div>
                                <div className="text-xs text-slate-500 dark:text-slate-400">
                                  {game.user.email}
                                </div>
                              </div>
                            </td>
                            <td className="px-6 py-4">
                              <span className="status-pill shadow-none bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200">
                                {game.source}
                              </span>
                            </td>
                            <td className="px-6 py-4">
                              {game.steamVerified ? (
                                <div className="flex items-center gap-1">
                                  <span className="status-pill shadow-none bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200">
                                    Verified
                                  </span>
                                  {game.steamName && (
                                    <div className="text-xs text-slate-500 dark:text-slate-400">
                                      {game.steamName}
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <span className="status-pill shadow-none bg-slate-100 text-slate-800 dark:bg-slate-900 dark:text-slate-200">
                                  Not verified
                                </span>
                              )}
                            </td>
                            <td className="px-6 py-4">
                              <div className="space-y-1">
                                {/* Build Number */}
                                {game.buildNumberVerified && game.currentBuildNumber ? (
                                  <div className="flex items-center gap-1">
                                    <span className="status-pill shadow-none bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200">
                                      Build #{game.currentBuildNumber}
                                    </span>
                                    {game.buildNumberSource && (
                                      <div className="text-xs text-slate-500 dark:text-slate-400">
                                        via {game.buildNumberSource}
                                      </div>
                                    )}
                                  </div>
                                ) : null}
                                
                                {/* Version Number */}
                                {game.versionNumberVerified && game.currentVersionNumber ? (
                                  <div className="flex items-center gap-1">
                                    <span className="status-pill shadow-none bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200">
                                      v{game.currentVersionNumber}
                                    </span>
                                    {game.versionNumberSource && (
                                      <div className="text-xs text-slate-500 dark:text-slate-400">
                                        via {game.versionNumberSource}
                                      </div>
                                    )}
                                  </div>
                                ) : null}
                                
                                {/* Show placeholder with specific info about what's missing */}
                                {!game.buildNumberVerified && !game.versionNumberVerified ? (
                                  <span className="status-pill shadow-none bg-slate-100 text-slate-800 dark:bg-slate-900 dark:text-slate-200">
                                    No version or build info
                                  </span>
                                ) : !game.buildNumberVerified ? (
                                  <span className="status-pill shadow-none bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200">
                                    Missing build number
                                  </span>
                                ) : !game.versionNumberVerified ? (
                                  <span className="status-pill shadow-none bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200">
                                    Missing version number
                                  </span>
                                ) : null}
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-slate-900 dark:text-white">
                              {game.updateHistoryCount}
                            </td>
                            <td className="px-6 py-4 text-xs text-slate-500 dark:text-slate-400">
                              {new Date(game.dateAdded).toLocaleDateString()}
                            </td>
                            <td className="px-6 py-4 text-sm font-medium">
                              <button
                                onClick={() => handleDeleteTrackedGame(game._id, game.title, game.user.name)}
                                className="text-red-600 hover:text-red-900 dark:text-red-400 dark:hover:text-red-300 text-sm"
                              >
                                Delete
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Pagination */}
                  {gamesPagination.totalPages > 1 && (
                    <div className="px-6 py-4 border-t border-slate-200 dark:border-slate-700">
                      <div className="flex justify-between items-center">
                        <div className="text-sm text-slate-700 dark:text-slate-300">
                          Page {gamesPagination.currentPage} of {gamesPagination.totalPages}
                        </div>
                        <div className="flex gap-2">
                          <button
                            onClick={() => loadTrackedGames(gamesPagination.currentPage - 1)}
                            disabled={!gamesPagination.hasPreviousPage}
                            className="btn-glass !py-2 !px-4 min-h-[40px] text-sm disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            Previous
                          </button>
                          <button
                            onClick={() => loadTrackedGames(gamesPagination.currentPage + 1)}
                            disabled={!gamesPagination.hasNextPage}
                            className="btn-glass !py-2 !px-4 min-h-[40px] text-sm disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            Next
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Settings Tab */}
            {activeTab === 'settings' && (
              <div className="game-card p-4 sm:p-6">
                <TrustedPostersSettings />
              </div>
            )}
          </>
        )}
        </div>
      </div>
    </>
  );
}
