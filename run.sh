#!/bin/bash

# CLI Wrapper 服务管理脚本

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$SCRIPT_DIR"
ENV_FILE="$PROJECT_ROOT/.env"
PID_FILE="$PROJECT_ROOT/.cli-wrapper.pid"
LOG_FILE="$PROJECT_ROOT/server.log"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

load_env() {
    if [ -f "$ENV_FILE" ]; then
        echo -e "${GREEN}✓${NC} Loading .env"
        export $(grep -v '^#' "$ENV_FILE" | grep -v '^$' | xargs)
    else
        echo -e "${YELLOW}⚠${NC}  No .env file found. Copy from: cp env.kiro .env"
    fi
}

is_running() {
    if [ -f "$PID_FILE" ]; then
        PID=$(cat "$PID_FILE")
        if ps -p "$PID" > /dev/null 2>&1; then
            return 0
        else
            rm -f "$PID_FILE"
        fi
    fi
    return 1
}

start() {
    if is_running; then
        echo -e "${YELLOW}⚠${NC}  Already running (PID: $(cat $PID_FILE))"
        return 1
    fi

    load_env
    cd "$PROJECT_ROOT"
    nohup npm start > "$LOG_FILE" 2>&1 &
    echo $! > "$PID_FILE"
    sleep 2

    if is_running; then
        echo -e "${GREEN}✓${NC} Started (PID: $(cat $PID_FILE))"
        echo "  Logs: tail -f $LOG_FILE"
    else
        echo -e "${RED}✗${NC} Failed to start"
        tail -20 "$LOG_FILE"
        return 1
    fi
}

stop() {
    if ! is_running; then
        echo -e "${YELLOW}⚠${NC}  Not running"
        return 0
    fi

    PID=$(cat "$PID_FILE")
    echo -e "${YELLOW}◼${NC}  Stopping (PID: $PID)..."
    kill "$PID"

    for i in {1..10}; do
        if ! ps -p "$PID" > /dev/null 2>&1; then
            rm -f "$PID_FILE"
            echo -e "${GREEN}✓${NC} Stopped"
            return 0
        fi
        sleep 1
    done

    kill -9 "$PID" 2>/dev/null || true
    rm -f "$PID_FILE"
    echo -e "${GREEN}✓${NC} Stopped (forced)"
}

restart() {
    stop
    sleep 1
    start
}

status() {
    if is_running; then
        PID=$(cat "$PID_FILE")
        echo -e "${GREEN}✓${NC} Running (PID: $PID)"
        ps -p "$PID" -o pid,vsz,rss,etime,command
    else
        echo -e "${RED}✗${NC} Not running"
    fi
}

logs() {
    if [ ! -f "$LOG_FILE" ]; then
        echo -e "${RED}✗${NC} No log file"
        return 1
    fi
    if [ "$1" == "-f" ]; then
        tail -f "$LOG_FILE"
    else
        tail -50 "$LOG_FILE"
    fi
}

case "$1" in
    start)   start ;;
    stop)    stop ;;
    restart) restart ;;
    status)  status ;;
    logs)    logs "$2" ;;
    *)
        echo "Usage: $0 {start|stop|restart|status|logs [-f]}"
        exit 1
        ;;
esac
