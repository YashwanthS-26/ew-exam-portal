import { Router } from 'express';
import { joinExam, getQuestionsForAttempt, saveAnswers } from '../controllers/studentController';
import { submitExam, reEvaluate } from '../controllers/evaluationController';
import { authMiddleware } from '../middleware/authMiddleware';

const router = Router();

router.post('/join', joinExam);
router.get('/:attemptId/questions', getQuestionsForAttempt);
router.post('/:attemptId/answers', saveAnswers);   // Bulk save answers via HTTP — primary guaranteed path
router.post('/:attemptId/submit', submitExam);
router.post('/:attemptId/re-evaluate', authMiddleware, reEvaluate); // Admin: re-calculate score for an attempt

export default router;
