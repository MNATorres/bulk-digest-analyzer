import { Router } from 'express';

export const healthRouter = Router();

healthRouter.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'bulk-digest-analyzer',
    uptime: process.uptime(),
  });
});
