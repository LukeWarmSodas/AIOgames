# Docker Deployment Guide

AIOgames provides pre-built Docker images for easy deployment. This guide covers multiple deployment options using the published Docker images.

## 🚀 Quick Start (Recommended)

The easiest way to deploy AIOgames is using our quick deployment script:

```bash
# Download and run the quick deploy script
curl -sSL https://raw.githubusercontent.com/LukeWarmSodas/AIOgames/main/scripts/quick-deploy.sh | bash
```

This script will:
- Download all necessary configuration files
- Create a secure `.env` file with random passwords
- Pull the latest Docker image
- Start the application

## 📦 Published Docker Images

Docker images are automatically built and published to GitHub Container Registry:

- **Latest stable**: `ghcr.io/lukewarmsodas/aiogames:latest`
- **Version tags**: `ghcr.io/lukewarmsodas/aiogames:v1.0.0`
- **Development**: `ghcr.io/lukewarmsodas/aiogames:main`

### Supported Architectures
- `linux/amd64` (Intel/AMD)
- `linux/arm64` (ARM, Apple Silicon)

## 🐳 Manual Deployment Options

### Option 1: Using Docker Compose (Recommended)

1. **Create deployment directory:**
```bash
mkdir aiogames && cd aiogames
```

2. **Download configuration:**
```bash
# Download docker-compose file
curl -o docker-compose.yml https://raw.githubusercontent.com/LukeWarmSodas/AIOgames/main/docker-compose.prod.yml

# Download environment template
curl -o .env.example https://raw.githubusercontent.com/LukeWarmSodas/AIOgames/main/.env.example
```

3. **Configure environment:**
```bash
cp .env.example .env
nano .env  # Edit with your settings
```

4. **Start services:**
```bash
docker-compose up -d
```

### Option 2: Simple Docker Run

```bash
docker run -d \
  --name aiogames \
  -p 3000:3000 \
  -v aiogames-db:/data/db \
  -e NEXTAUTH_SECRET="your-secure-secret" \
  -e NEXTAUTH_URL="http://localhost:3000" \
  ghcr.io/lukewarmsodas/aiogames:latest
```

## ⚙️ Environment Configuration

### Required Environment Variables

| Variable | Description | Example |
|----------|-------------|---------|
| `NEXTAUTH_SECRET` | JWT signing secret | `your-secure-random-secret` |
| `NEXTAUTH_URL` | Application base URL | `http://localhost:3000` |

### Optional Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `NODE_ENV` | Runtime environment | `production` |

### Example .env File

```bash
# Authentication
NEXTAUTH_URL=http://localhost:3000
NEXTAUTH_SECRET=your-super-secure-secret-key

# App Settings
NODE_ENV=production
```

## 🗄️ Database

The library is one SQLite file at `/data/db/aiogames.db`. Mount a volume there, on a disk of the same machine. See [SQLITE.md](SQLITE.md) for backups and for moving from the MongoDB version.

## 🔒 Security Considerations

### Production Checklist

- [ ] Change default `NEXTAUTH_SECRET` to a secure random value
- [ ] Configure firewall rules (port 3000)
- [ ] Use HTTPS in production (reverse proxy recommended)
- [ ] Regularly update Docker images
- [ ] Monitor container logs

### Recommended Nginx Configuration

```nginx
server {
    listen 80;
    server_name your-domain.com;
    
    location / {
        proxy_pass http://localhost:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

## 📊 Monitoring & Maintenance

### Health Checks

The Docker image includes built-in health checks:

```bash
# Check container health
docker ps

# View health check logs
docker inspect aiogames | grep -A 10 "Health"
```

### Logs

```bash
# View application logs
docker-compose logs -f aiogames
```

### Updates

```bash
# Pull latest image
docker pull ghcr.io/lukewarmsodas/aiogames:latest

# Restart with new image
docker-compose down
docker-compose up -d
```

### Backups

See [SQLITE.md](SQLITE.md): stop the container and copy the database file.

## 🔧 Troubleshooting

### Common Issues

1. **Container won't start:**
   - Check environment variables
   - Check Docker logs

2. **Database problems:**
   - Make sure `/data/db` is on a volume of a local disk
   - Coming from the MongoDB version, run the import first ([SQLITE.md](SQLITE.md))

3. **Application errors:**
   - Check `NEXTAUTH_SECRET` is set
   - Verify all required environment variables
   - Check application logs

### Debug Commands

```bash
# Check container status
docker-compose ps

# View detailed logs
docker-compose logs --details

# Access container shell
docker exec -it aiogames sh
```

## 🆙 Migration from Source Build

If you're currently building from source:

1. **Export your data** (if needed)
2. **Stop current containers**
3. **Update to published image deployment**
4. **Import your data** (if needed)

```bash
# Stop source build
docker-compose down

# Switch to published image
curl -sSL https://raw.githubusercontent.com/LukeWarmSodas/AIOgames/main/scripts/quick-deploy.sh | bash
```

## 📞 Support

- **GitHub Issues**: [Report bugs or request features](https://github.com/LukeWarmSodas/AIOgames/issues)
- **Discussions**: [Community support](https://github.com/LukeWarmSodas/AIOgames/discussions)
- **Documentation**: [Full documentation](https://github.com/LukeWarmSodas/AIOgames/docs)

---

*Updated: December 2024 | AIOgames v1.0*
