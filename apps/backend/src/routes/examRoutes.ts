import { Router } from 'express';
import {
    createExam, getExams, getExam, publishExam, getStats,
    addQuestions, getExamQuestions, updateExam, getResults, getAllResults,
    deleteExam, addSingleQuestion, deleteSingleQuestion, joinExam,
    validateExam, grantReattempt, resumeExam, getLiveMonitoring, getAppVersionConfig,
    deleteExamResult, applyGraceMarks, addExamTime
} from '../controllers/examController';
import {
    getInvigilatorLink,
    getQrStatusFallback,
    requestQrVerification,
    resetStudentQrVerification,
    revokeInvigilatorLink,
    rotateInvigilatorLink,
} from '../controllers/qrController';
import {
    acknowledgeSecurityAlert,
    getExamSecurityAlerts,
} from '../controllers/securityController';
import { authMiddleware } from '../middleware/authMiddleware';

const router = Router();

// ─── PUBLIC (Student Client / Pre-join) ─────────────────────────────────────
router.get('/app-version', getAppVersionConfig); // Authoritative application version
router.post('/join', joinExam);              // Student joins exam
router.post('/qr-request', requestQrVerification); // Student QR verification init/recovery
router.get('/qr-status/:attemptId', getQrStatusFallback); // Low-frequency fallback only when socket disconnected
router.get('/validate/:examCode', validateExam);  // Validate exam code (step 1)

// ─── PROTECTED ADMIN ROUTES ──────────────────────────────────────────────────
router.get('/stats', authMiddleware, getStats);
router.get('/results', authMiddleware, getAllResults);
router.get('/', authMiddleware, getExams);

// Protected - create
router.post('/', authMiddleware, createExam);

// Single exam (order matters: specific paths before :id params)
router.get('/:id', authMiddleware, getExam);
router.patch('/:id', authMiddleware, updateExam);
router.delete('/:id', authMiddleware, deleteExam);
router.post('/:id/publish', authMiddleware, publishExam);

// Questions bulk
router.post('/:id/questions', authMiddleware, addQuestions);
router.get('/:id/questions', authMiddleware, getExamQuestions);

// Questions single (save-as-you-go)
router.post('/:id/questions/single', authMiddleware, addSingleQuestion);
router.delete('/:id/questions/:qid', authMiddleware, deleteSingleQuestion);

// Results
router.get('/:id/results', authMiddleware, getResults);
router.delete('/:id/results/:resultId', authMiddleware, deleteExamResult);
router.post('/:id/results/grace-marks', authMiddleware, applyGraceMarks);

// Live Monitoring & Time Extension
router.get('/:id/monitoring', authMiddleware, getLiveMonitoring);
router.post('/:id/extend-time', authMiddleware, addExamTime);

// Grant re-attempt to a student
router.post('/:id/reattempt', authMiddleware, grantReattempt);

// Resume exam for a student
router.post('/:id/resume', authMiddleware, resumeExam);

// Admin QR verification & Invigilator link controls
router.get('/:id/invigilator-link', authMiddleware, getInvigilatorLink);
router.post('/:id/invigilator-link/rotate', authMiddleware, rotateInvigilatorLink);
router.post('/:id/invigilator-link/revoke', authMiddleware, revokeInvigilatorLink);
router.post('/:id/qr-reset', authMiddleware, resetStudentQrVerification);

// Admin Security Monitoring & Alert Acknowledgement
router.get('/:id/security-alerts', authMiddleware, getExamSecurityAlerts);
router.post('/:id/security-alerts/:alertId/acknowledge', authMiddleware, acknowledgeSecurityAlert);

export default router;
