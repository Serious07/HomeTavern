import dotenv from 'dotenv';
import path from 'path';

// Load environment variables from server/.env BEFORE any other imports
const envPath = path.join(__dirname, '..', '.env');
console.log('[DEBUG] Loading .env from:', envPath);
dotenv.config({ path: envPath });
console.log('[DEBUG] LLM_BASE_URL:', process.env.LLM_BASE_URL);
console.log('[DEBUG] LLM_MODEL:', process.env.LLM_MODEL);

import express, { Application, Request, Response } from 'express';
import cors from 'cors';
import { userRepository } from './repositories/user.repository';
import { authService } from './services/auth.service';
import authRoutes from './routes/auth';
import adminRoutes from './routes/admin';
import characterRoutes from './routes/characters';
import chatRoutes from './routes/chats';
import messageRoutes from './routes/messages';
import heroRoutes from './routes/hero';
import contextRoutes from './routes/context';
import compressionRoutes from './routes/compression';
import translateRoutes from './routes/translate';
import systemPromptsRoutes from './routes/system-prompts';
import settingsRoutes from './routes/settings';
import quickRepliesRoutes from './routes/quick-replies';
import llmConnectionsRoutes from './routes/llm-connections';
import { initLlmConnectionsTable, seedConnectionsFromEnv } from './utils/llm-connections-init';
import memoryRoutes from './routes/memory';
import { memoryQueue } from './memory/queue';

const app: Application = express();
const PORT = parseInt(process.env.PORT || '4000', 10);

// Timeout settings (in milliseconds) - 60 minutes for large history loading/compression
const REQUEST_TIMEOUT = parseInt(process.env.REQUEST_TIMEOUT || '3600000', 10);
const SERVER_REQUEST_TIMEOUT = parseInt(process.env.SERVER_REQUEST_TIMEOUT || '3600000', 10);

console.log(`[Timeout] Request timeout: ${REQUEST_TIMEOUT}ms (${REQUEST_TIMEOUT / 60000} minutes)`);
console.log(`[Timeout] Server request timeout: ${SERVER_REQUEST_TIMEOUT}ms (${SERVER_REQUEST_TIMEOUT / 60000} minutes)`);

// Middleware
const corsOrigin = process.env.CORS_ORIGIN || '*';
app.use(cors({
  origin: corsOrigin === '*' ? '*' : corsOrigin.split(',')
}));

// Увеличиваем лимит размера тела запроса до 100MB для поддержки загрузки аватарок
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));

// Start server
const HOST = '0.0.0.0';

// Set HTTP server timeout for large operations (loading huge chat histories, compression)
// Setting both server.timeout and connection.setTimeout for comprehensive coverage
const serverModule = app.listen(PORT, HOST, async () => {
  console.log(`Server is running on http://localhost:${PORT}`);
  console.log(`Server is also accessible on LAN:`);
  console.log(`  - http://127.0.0.1:${PORT}`);
  console.log(`  - Use your machine's IP address from other devices on the network`);
  
  // Set timeout for all connections (60 minutes)
  serverModule.timeout = SERVER_REQUEST_TIMEOUT;
  serverModule.keepAliveTimeout = SERVER_REQUEST_TIMEOUT + 1000;
  
  // Also set on each new connection
  serverModule.on('connection', (socket) => {
    socket.setTimeout(SERVER_REQUEST_TIMEOUT);
    socket.on('timeout', () => {
      console.warn('[Server] Connection timeout reached');
    });
  });

  // Инициализация администратора после запуска сервера
  await initializeAdminUser();
});

// Health check route
app.get('/api/health', (req: Request, res: Response) => {
  res.json({ status: 'ok', message: 'HomeTavern Server is running' });
});

// Auth routes
app.use('/api/auth', authRoutes);

// Admin routes
app.use('/api/admin', adminRoutes);

// Character routes
app.use('/api/characters', characterRoutes);

// Chat routes
app.use('/api/chats', chatRoutes);

// Message routes
app.use('/api', messageRoutes);

// Hero routes
app.use('/api/hero', heroRoutes);

// Context routes (token usage tracking)
app.use('/api/context', contextRoutes);

// Compression routes (smart history compression)
app.use('/api/compression', compressionRoutes);

// Translation routes
app.use('/api/translate', translateRoutes);

// System Prompts routes
app.use('/api/system-prompts', systemPromptsRoutes);

// Settings routes
app.use('/api/settings', settingsRoutes);

// Quick Replies routes («Быстрый ответ»)
app.use('/api/quick-replies', quickRepliesRoutes);

// LLM Connections routes
app.use('/api/llm-connections', llmConnectionsRoutes);

// Memory mode routes (режим «Память»)
app.use('/api/memory', memoryRoutes);

// Initialize LLM connections table
initLlmConnectionsTable();

// Фоновая очередь режима «Память»: одна задача на процесс, preempt по ходу
// пользователя (см. §12). Выключается MEMORY_ENABLED=0.
memoryQueue.start();

// Автоматическое создание администратора при первом запуске
const initializeAdminUser = async () => {
  try {
    const allUsers = userRepository.getAllUsers();
    
    if (allUsers.length === 0) {
      // Создаем первого администратора
      const adminUsername = process.env.ADMIN_USERNAME || 'admin';
      const adminPassword = process.env.ADMIN_PASSWORD || 'admin123';
      
      const admin = await authService.createAdmin(adminUsername, adminPassword);
      
      console.log('='.repeat(50));
      console.log('Первый администратор создан автоматически:');
      console.log(`  Логин: ${admin.username}`);
      console.log(`  Пароль: ${adminPassword}`);
      console.log('='.repeat(50));
    }

    // Seed LLM connections from .env for the first admin user
    const firstAdmin = allUsers.find((u: any) => u.role === 'admin');
    if (firstAdmin) {
      try {
        const createdIds = seedConnectionsFromEnv(firstAdmin.id);
        if (createdIds.length > 0) {
          console.log(`[LLM Connections] Seeded ${createdIds.length} connection(s) from .env`);
        }
      } catch (seedError) {
        console.warn('[LLM Connections] Seeding from .env failed (table may not exist yet):', seedError);
      }
    }
  } catch (error) {
    console.error('Ошибка при создании администратора:', error);
  }
};

