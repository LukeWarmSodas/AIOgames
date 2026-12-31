import { NextResponse } from 'next/server';
import connectDB from '../../../../lib/db';
import { User, TrackedGame } from '../../../../lib/models';
import { getCurrentUser } from '../../../../lib/auth';

// GET: Get admin dashboard stats
export async function GET() {
  try {
    const user = await getCurrentUser();
    
    // For now, we'll consider any user an admin. In production, you'd check user roles
    if (!user) {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }

    await connectDB();

    // Get system statistics
    const [totalUsers, users, trackedGames, recentUsers] = await Promise.all([
      User.countDocuments(),
      User.find().select('_id').lean<Array<{ _id: unknown }>>(),
      TrackedGame.find()
        .select('userId title source image updateHistory._id')
        .lean<Array<{ userId?: unknown; title?: string; source?: string; image?: string; updateHistory?: unknown[] }>>(),
      // Recent users (last 7 days)
      User.find({
        createdAt: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) }
      }).sort({ createdAt: -1 }).limit(10),
    ]);

    // Active users are the ones who have tracked games.
    const trackingUserIds = new Set(trackedGames.map(game => String(game.userId)));
    const activeUsers = users.filter(user => trackingUserIds.has(String(user._id))).length;
    const totalUpdates = trackedGames.reduce((total, game) => total + (game.updateHistory?.length ?? 0), 0);

    const byTitle = new Map<string | undefined, { title?: string; trackingCount: number; source?: string; image: string | null }>();
    for (const { title, source, image } of trackedGames) {
      const entry = byTitle.get(title);
      if (entry) entry.trackingCount += 1;
      else byTitle.set(title, { title, trackingCount: 1, source, image: image ?? null });
    }
    const topTrackedGames = [...byTitle.values()]
      .sort((a, b) => b.trackingCount - a.trackingCount)
      .slice(0, 10);

    return NextResponse.json({
      stats: {
        totalUsers,
        totalTrackedGames: trackedGames.length,
        activeUsers,
        totalUpdates,
        newUsersThisWeek: recentUsers.length
      },
      recentUsers: recentUsers.map(user => ({
        id: user._id,
        name: user.name,
        email: user.email,
        createdAt: user.createdAt,
        preferences: user.preferences
      })),
      topTrackedGames,
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    console.error('Error fetching admin stats:', error);
    return NextResponse.json(
      { error: 'Failed to fetch admin statistics' },
      { status: 500 }
    );
  }
}