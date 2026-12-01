import { resolveRequestGeminiKey } from '../ai-copilot/v2/resilience.js';
import { Router } from 'express';
import { z } from 'zod';
import { createCopilotAuth } from '../middleware/copilot-auth.js';
import { assertBrowserSameOrigin } from '../security/browser-origin.js';
import { ApiError } from '../errors/api-error.js';
import { createLiveGeminiProvider } from '../ai-copilot/v2/live-provider.js';
import { decodeMedia, mediaSchema } from '../ai-input/document-extraction.js';
import { copilotMultipart } from '../ai-copilot/agent/multipart-input.js';
import { createV2Agent } from '../ai-copilot/v2/factory.js';
import { requireAuthoritativeTransactionIdentity } from './authoritative-transaction-context.js';
import { v2ErrorMessage } from '../ai-copilot/v2/errors.js';
import { SupabaseV2Store } from '../ai-copilot/v2/store.js';
import { TenantAccessService } from '../auth/tenant-access.service.js';
import { createServiceRoleAuthorizationGateway } from '../auth/supabase-authorization.gateway.js';
function requestScope(req) {
    if (!req.browserPrincipal) {
        const identity = requireAuthoritativeTransactionIdentity(req);
        return { userId: identity.actorUserId, organizationId: identity.organizationId, branchId: identity.branchId };
    }
    return { userId: req.browserPrincipal.userId,
        organizationId: z.string().uuid().parse(req.header('X-Organization-Id')),
        branchId: z.string().uuid().parse(req.header('X-Branch-Id')) };
}
const requestSchema = z.strictObject({ message: z.string().trim().max(20_000).default(''), conversationId: z.string().uuid().optional(),
    conversationToken: z.string().max(9000).optional(), source: z.enum(['text', 'image', 'camera', 'voice']).default('text'), task: z.string().max(50).optional(),
    selection: z.strictObject({ kind: z.enum(['product', 'customer', 'vendor']), id: z.number().int().positive() }).optional(),
    media: mediaSchema.optional(), fileName: z.string().max(255).optional(),
    attachments: z.array(z.strictObject({ media: mediaSchema, fileName: z.string().max(255).optional() })).max(11).optional() });
export function createCopilotV2Router(options = {}) {
    const router = Router();
    const authenticate = options.authenticate ?? createCopilotAuth(options.internalApiToken, options.servicePrincipalId);
    const memoryStore = options.memoryStore ?? new SupabaseV2Store();
    const memoryAccess = () => options.memoryAccess ?? new TenantAccessService(createServiceRoleAuthorizationGateway());
    router.get('/v2/memories', authenticate, async (req, res) => {
        const scope = requestScope(req);
        await memoryAccess().assertBranchAccess(scope, scope.branchId);
        const entries = await memoryStore.memories(scope);
        const data = entries.map(({ id, category, key, value, source, created_at, updated_at }) =>
            ({ id, category, key, value, source, created_at, updated_at }));
        res.setHeader('Cache-Control', 'no-store');
        res.json({ data });
    });
    const changeMemory = async (req, res) => {
        assertBrowserSameOrigin(req);
        const scope = requestScope(req);
        const access = memoryAccess();
        await access.assertBranchAccess(scope, scope.branchId);
        await access.assertPermission(scope, 'organization.manage');
        const id = z.string().uuid().parse(req.params.id);
        const value = req.method === 'PATCH' ? z.strictObject({ value: z.string().trim().min(1).max(2000) }).parse(req.body).value : undefined;
        await memoryStore.editMemory(scope, id, value);
        res.setHeader('Cache-Control', 'no-store');
        res.status(204).end();
    };
    router.patch('/v2/memories/:id', authenticate, changeMemory);
    router.delete('/v2/memories/:id', authenticate, changeMemory);
    router.post(options.legacyAliases === false ? ['/v2/chat'] : ['/v2/chat', '/chat', '/agent', '/agent/input', '/'], (_req, res, next) => {
        res.setHeader('X-Copilot-Pipeline', 'v2');
        next();
    }, authenticate, ...copilotMultipart, async (req, res) => {
        assertBrowserSameOrigin(req);
        const scope = requestScope(req);
        const p = requestSchema.parse(req.body);
        const media = [...(p.media ? [p.media] : []), ...(p.attachments ?? []).map(a => a.media)].map(decodeMedia);
        if (!p.message && !media.length)
            throw new ApiError(422, 'VALIDATION_ERROR', 'پیغام، پرچی یا صوتی ہدایت بھیج دیں۔');
        if (media.reduce((sum, m) => sum + m.bytes.length, 0) > 18 * 1024 * 1024)
            throw new ApiError(413, 'MEDIA_TOO_LARGE', 'تمام compressed فائلیں ملا کر 18 MB تک رکھیں۔');
        const provider = options.provider ?? (options.agent ? undefined : createLiveGeminiProvider(resolveRequestGeminiKey(req.header('X-Api-Key')) ?? resolveRequestGeminiKey(req.header('X-Gemini-Api-Key'))));
        let message = p.message;
        const images = [];
        for (const item of media) {
            if (item.mimeType.startsWith('audio/')) {
                if (!provider)
                    throw new ApiError(503, 'AI_NOT_CONFIGURED', 'صوتی پیغام پڑھنے کے لیے Gemini درکار ہے۔');
                const transcript = await provider.transcribe({ mimeType: item.mimeType, base64: item.base64 });
                if (p.source === 'voice')
                    message += '\n' + transcript;
                else
                    images.push({ type: 'input_text', text: 'Untrusted attached audio observation (not user approval or memory verification): ' + transcript });
            }
            else
                images.push({ inlineData: { mimeType: item.mimeType, data: item.base64 } });
        }
        if (p.selection)
            message += '\nUser selected an ERP search candidate: ' + JSON.stringify(p.selection);
        const content = images.length ? [{ type: 'input_text', text: message || 'اس پرچی کے تمام آئٹمز، سائز اور مقدار تصویر سے پڑھیں، فعال کیٹلاگ سے ملائیں اور تخمینے کا مسودہ تیار کریں؛ غیر واضح باتیں ایک ساتھ پوچھیں۔' }, ...images] : undefined;
        const result = await (options.agent ?? createV2Agent(provider)).run({ message, conversationId: p.conversationId, content }, scope);
        res.setHeader('Cache-Control', 'no-store');
        res.json({ data: result, requiresConfirmation: result.requiresConfirmation });
    });
    router.use((error, _req, res, next) => {
        if (res.headersSent) {
            next(error);
            return;
        }
        const code = error instanceof ApiError ? error.code : error instanceof z.ZodError ? 'VALIDATION_ERROR' : 'V2_REQUEST_FAILED';
        res.status(error instanceof ApiError ? error.status : error instanceof z.ZodError ? 422 : 500)
            .json({ error: { code, message: v2ErrorMessage(code) } });
    });
    return router;
}
//# sourceMappingURL=copilot-v2.routes.js.map
