import { io, Socket } from 'socket.io-client';

const RAW_SOCKET_URL = (import.meta.env.VITE_SOCKET_URL || import.meta.env.VITE_API_URL || 'https://ew-exam-portal-backend.onrender.com')
  .replace(/\/+$/, '')
  .replace(/\/api$/, '');

class SocketService {
  private socket: Socket | null = null;
  private monitorExamId: string | null = null;
  private authTokenSnapshot: string | null = null;

  connect() {
    const currentToken = localStorage.getItem('auth_token') || '';
    if (this.socket && this.authTokenSnapshot !== currentToken) {
      this.socket.disconnect();
      this.socket = null;
    }

    if (!this.socket) {
      this.authTokenSnapshot = currentToken;
      this.socket = io(RAW_SOCKET_URL, {
        transports: ['polling', 'websocket'],
        auth: (cb) => {
          cb({ token: localStorage.getItem('auth_token') || '' });
        },
        autoConnect: true,
        reconnection: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 5000,
      });

      this.socket.on('connect', () => {
        console.log('Connected to real-time server:', this.socket?.id);
        // Re-join admin room on every reconnect (covers server restarts)
        this.socket?.emit('admin_join');
        if (this.monitorExamId) {
          this.socket?.emit('admin_monitor_exam', { examId: this.monitorExamId });
        }
      });

      this.socket.on('disconnect', () => {
        console.log('Disconnected from real-time server — will auto-reconnect');
      });
    }
    return this.socket;
  }

  setMonitorExamId(examId: string | null) {
    this.monitorExamId = examId;
    if (examId && this.socket?.connected) {
      this.socket.emit('admin_monitor_exam', { examId });
    }
  }

  disconnect() {
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
    }
    this.monitorExamId = null;
    this.authTokenSnapshot = null;
  }

  getSocket(): Socket | null {
    return this.socket;
  }
}

export const socketService = new SocketService();
export default socketService;
