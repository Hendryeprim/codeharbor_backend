import express from 'express';
import {
  getEmployeeDashboard,
  getMyProjects,
  getMyProjectDetails,
  startProject,
  updateProjectProgress,
  uploadProjectSubmission,
  getMyTasks,
  updateMyTaskStatus,
  getMySubmissions,
  getMyNotifications,
  markMyNotificationRead,
  markAllMyNotificationsRead,
  sendAdminMessage,
  getMySentMessages,
  getEmployeeChatMessages,
  sendEmployeeChatMessage,
  deleteEmployeeChatMessage,
  getMyProfile,
  updateMyProfile,
  getSubmissionExecution,
  rerunSubmissionExecution,
  deleteMyProject,
  deleteMySubmission,
} from '../controllers/employeePortalController.js';
import {
  getMyAssignedSkills,
  getMySkillLevelTasks,
  getMyTaskDetails,
  getMyTaskRepoFiles,
  downloadMyTaskWorkspaceZip,
  runTaskCode,
  submitTask,
  startTaskTerminal,
  streamTaskTerminal,
  sendTaskTerminalInput,
  stopTaskTerminal,
  stopTaskPreview,
  getTaskEnvironmentStatus,
  createTaskVenv,
} from '../controllers/skillTaskController.js';
import { authenticate, requireEmployee } from '../middleware/auth.js';
import { uploadProjectArchive, uploadChatMedia } from '../middleware/upload.js';

const router = express.Router();

// Strict RBAC middleware: Authenticated and role must be EMPLOYEE
router.use(authenticate, requireEmployee);

// Dashboard
router.get('/dashboard', getEmployeeDashboard);

// Projects
router.get('/projects', getMyProjects);
router.get('/projects/:id', getMyProjectDetails);
router.delete('/projects/:id', deleteMyProject);
router.patch('/projects/:id/start', startProject);
router.patch('/projects/:id/progress', updateProjectProgress);
router.post('/projects/upload', uploadProjectArchive.single('file'), uploadProjectSubmission);
router.post('/projects/:id/upload', uploadProjectArchive.single('file'), uploadProjectSubmission);

// Tasks
router.get('/tasks', getMyTasks);
router.patch('/tasks/:id/status', updateMyTaskStatus);

// Submissions
router.get('/submissions', getMySubmissions);
router.delete('/submissions/:submissionId', deleteMySubmission);
router.get('/submissions/:versionId/execution', getSubmissionExecution);
router.post('/submissions/:versionId/run', rerunSubmissionExecution);

// Notifications & Messaging with Admin
router.get('/notifications', getMyNotifications);
router.get('/notifications/sent', getMySentMessages);
router.post('/notifications/send', sendAdminMessage);
router.patch('/notifications/read-all', markAllMyNotificationsRead);
router.patch('/notifications/:id/read', markMyNotificationRead);

// WhatsApp-style Employee <-> Admin Chat
router.get('/chat/messages', getEmployeeChatMessages);
router.post('/chat/send', uploadChatMedia.single('file'), sendEmployeeChatMessage);
router.delete('/chat/messages/:messageId', deleteEmployeeChatMessage);

// Profile (Primary skill is read-only)
router.get('/profile', getMyProfile);
router.patch('/profile', updateMyProfile);

// ─── SKILL-BASED CURRICULUM & TASKS (EMPLOYEE-SPECIFIC) ──────────────────────
router.get('/curriculum/skills', getMyAssignedSkills);
router.get('/curriculum/skills/:skillSlug/tasks', getMySkillLevelTasks);
router.get('/curriculum/tasks/:taskId', getMyTaskDetails);
router.get('/curriculum/tasks/:taskId/repo-files', getMyTaskRepoFiles);
router.get('/curriculum/tasks/:taskId/download-zip', downloadMyTaskWorkspaceZip);
router.post('/curriculum/tasks/:taskId/download-zip', downloadMyTaskWorkspaceZip);
router.post('/curriculum/tasks/:taskId/run', runTaskCode);
router.post('/curriculum/tasks/:taskId/terminal/start', startTaskTerminal);
router.get('/curriculum/tasks/:taskId/terminal/:sessionId/stream', streamTaskTerminal);
router.post('/curriculum/tasks/:taskId/terminal/:sessionId/input', sendTaskTerminalInput);
router.post('/curriculum/tasks/:taskId/terminal/:sessionId/stop', stopTaskTerminal);
router.post('/curriculum/tasks/:taskId/preview/stop', stopTaskPreview);
router.post('/curriculum/tasks/:taskId/env/status', getTaskEnvironmentStatus);
router.post('/curriculum/tasks/:taskId/env/create-venv', createTaskVenv);
router.post('/curriculum/tasks/:taskId/submit', submitTask);

export default router;
