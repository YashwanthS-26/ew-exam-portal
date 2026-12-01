import { Router } from 'express';
import {
    approveStudentQr,
    invigilatorAuthMiddleware,
    rejectStudentQr,
    scanStudentQr,
    validateInvigilatorSession,
} from '../controllers/qrController';

const router = Router();

router.use(invigilatorAuthMiddleware);

router.post('/session', validateInvigilatorSession);
router.post('/scan', scanStudentQr);
router.post('/approve', approveStudentQr);
router.post('/reject', rejectStudentQr);

export default router;
