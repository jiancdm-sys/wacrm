#!/usr/bin/env bash
# Instala o servidor do WhatsApp (Evolution API) numa VM Ubuntu/Debian nova.
# Uso (na VM, como root):  bash setup.sh
# Gera as chaves, usa <ip>.sslip.io como domínio HTTPS gratuito e sobe tudo.
set -euo pipefail
cd "$(dirname "$0")"

# 1. Swap de 2 GB (a e2-micro tem só 1 GB de RAM).
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  sysctl -w vm.swappiness=10 && echo 'vm.swappiness=10' > /etc/sysctl.d/99-swap.conf
fi

# 2. Docker.
if ! command -v docker >/dev/null; then
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker

# 3. Atualizações de segurança automáticas.
apt-get install -y unattended-upgrades >/dev/null 2>&1 || true

# 4. .env (só na primeira vez).
if [ ! -f .env ]; then
  IP=$(curl -fsS https://api.ipify.org)
  cat > .env <<ENV
DOMAIN=$(echo "$IP" | tr '.' '-').sslip.io
EVOLUTION_API_KEY=$(openssl rand -hex 24)
POSTGRES_PASSWORD=$(openssl rand -hex 16)
EVOLUTION_VERSION=v2.3.7
ENV
  chmod 600 .env
fi

docker compose pull
docker compose up -d
sleep 20
. ./.env
echo
echo "==================================================="
echo " Evolution API no ar em: https://$DOMAIN"
echo " Coloque na Vercel (projeto pyros-crm):"
echo "   EVOLUTION_API_URL=https://$DOMAIN"
echo "   EVOLUTION_API_KEY=(veja o arquivo .env nesta pasta)"
echo "==================================================="
curl -fsS "https://$DOMAIN" >/dev/null && echo "HTTPS ok" || echo "HTTPS ainda subindo (o certificado leva ~1 min)"
