import axios from 'axios';

export function normalizeApiBase(rawUrl: string | undefined | null): string {
  const cleaned = String(rawUrl || 'https://ew-exam-portal-backend.onrender.com/api')
    .trim()
    .replace(/\/+$/, '');
  return cleaned.endsWith('/api') ? cleaned : `${cleaned}/api`;
}

// Configure the base URL for the backend API
const api = axios.create({
  baseURL: normalizeApiBase(import.meta.env.VITE_API_URL),
  headers: {
    'Content-Type': 'application/json',
  },
});

// Attach JWT token from localStorage to every request
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('auth_token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

export default api;
