# Authentication Setup Guide

## Overview
AIOgames uses NextAuth.js for secure authentication with user accounts in the SQLite database ([SQLITE.md](SQLITE.md)). All features require user authentication.

## Environment Configuration

### Update .env
Replace the placeholders in your `.env` file:

```env
# Generate a secure secret (use: openssl rand -base64 32)
NEXTAUTH_SECRET=your-secure-random-string-here

# For development
NEXTAUTH_URL=http://localhost:3000
```

### Generate NextAuth Secret
Run this command to generate a secure secret:
```bash
openssl rand -base64 32
```

Copy the output and use it as your `NEXTAUTH_SECRET`.

## User Management

### Registration Process
1. Users visit `/auth/signup`
2. Provide name, email, and password (6+ characters)
3. System validates email uniqueness
4. Password is hashed with bcrypt (12 rounds)
5. User is automatically signed in after registration

### Login Process
1. Users visit `/auth/signin`
2. Provide email and password
3. System verifies credentials against the database
4. Session is created with JWT strategy
5. User is redirected to main dashboard

### Security Features
- Passwords hashed with bcrypt (salt rounds: 12)
- Session-based authentication with NextAuth.js
- Protected API routes require authentication
- Middleware redirects unauthenticated users to login
- User-specific data isolation (each user sees only their tracked games)

## Database Schema

### User Model
```javascript
{
  email: String (required, unique, lowercase),
  password: String (required, hashed),
  name: String (required),
  createdAt: Date,
  lastLogin: Date,
  preferences: {
    theme: String (light|dark|system),
    notifications: {
      email: Boolean,
      updateFrequency: String (immediate|daily|weekly)
    }
  },
  isActive: Boolean
}
```

### TrackedGame Model (User-Associated)
```javascript
{
  userId: ObjectId (reference to User, required),
  gameId: String (required),
  title: String (required),
  // ... other game fields
}
```

## API Authentication

All API routes (except auth endpoints) require authentication:

```javascript
import { getCurrentUser } from '../../../lib/auth';

export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  
  // Continue with authenticated logic...
}
```

## Protected Routes

The middleware automatically protects all routes except:
- `/auth/signin` - Login page
- `/auth/signup` - Registration page  
- `/api/auth/*` - NextAuth API routes

Unauthenticated users are redirected to `/auth/signin`.

## Troubleshooting

### Common Issues

1. **Database Error**: 
   - Check the log for "Could not open the SQLite database"
   - Make sure the app can write to the folder of `SQLITE_PATH`

2. **Authentication Not Working**:
   - Verify NEXTAUTH_SECRET is set and secure
   - Check NEXTAUTH_URL matches your domain

3. **Registration Fails**:
   - Check for duplicate email addresses
   - Verify password meets minimum requirements (6 characters)

4. **Session Issues**:
   - Clear browser cookies/localStorage
   - Restart the application
   - Verify NextAuth configuration

### Debug Mode
Enable debug logging by adding to `.env`:
```env
NEXTAUTH_DEBUG=true
```

## Production Deployment

### Environment Variables for Production
```env
NEXTAUTH_URL=https://yourdomain.com
NEXTAUTH_SECRET=your-production-secret-key
NODE_ENV=production
```

### Security Considerations
1. Use a secure, random NEXTAUTH_SECRET (minimum 32 characters)
2. Enable HTTPS in production
3. Regularly rotate secrets and passwords
4. Monitor for suspicious authentication attempts

## Support

If you encounter issues:
1. Check the troubleshooting section above
2. Verify your `.env` configuration
3. Review the console for error messages