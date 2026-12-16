import * as service from '../services/sellerApplicationService.js';
import {
  createApplicationSchema,
  rejectApplicationSchema,
  approveApplicationSchema,
  listApplicationsQuerySchema,
} from '../validators/sellerApplicationValidators.js';
import { ok, created } from '../utils/response.js';

/** POST /v1/seller-applications — buyer submits the /become-seller form. */
export async function create(req, res) {
  const body = createApplicationSchema.parse(req.body);
  const application = await service.createApplication({ applicantId: req.auth.userId, data: body });
  return created(res, application);
}

/** GET /v1/seller-applications/me — own status (null when never applied). */
export async function me(req, res) {
  const application = await service.getOwnApplication(req.auth.userId);
  return ok(res, application);
}

/** GET /v1/seller-applications — admin queue (status filter + pagination). */
export async function list(req, res) {
  const query = listApplicationsQuerySchema.parse(req.query);
  const { items, meta } = await service.listApplications(query);
  return ok(res, items, meta);
}

/** GET /v1/seller-applications/:id — owner or admin (ownership middleware ran first). */
export async function getById(req, res) {
  const application = await service.getApplicationById(req.params.id);
  return ok(res, application);
}

/** POST /v1/seller-applications/:id/approve — admin; promotes buyer → seller. */
export async function approve(req, res) {
  const body = approveApplicationSchema.parse(req.body ?? {});
  const result = await service.approveApplication({
    id: req.params.id,
    adminId: req.auth.userId,
    note: body.note,
  });
  return ok(res, result);
}

/** POST /v1/seller-applications/:id/reject — admin; requires a note. */
export async function reject(req, res) {
  const body = rejectApplicationSchema.parse(req.body ?? {});
  const application = await service.rejectApplication({
    id: req.params.id,
    adminId: req.auth.userId,
    note: body.note,
  });
  return ok(res, application);
}
