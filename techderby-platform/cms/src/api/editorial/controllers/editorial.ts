import { sendEmail } from '../../../services/email-delivery';
import { enqueueCampaign } from '../../../services/email-campaign';
import { activateWriterAccess } from '../../../utils/writer-access';
import { randomUUID } from 'node:crypto';
import { enqueueEmail } from '../../../services/email-queue';
import { ARTICLE_CATEGORIES as CMS_ARTICLE_CATEGORIES } from '../../../constants/article-categories';
import sanitizeHtml from 'sanitize-html';
import {
  unsubscribeHeaders,
  unsubscribeLinks,
  type MailingListRecipient,
} from '../../../utils/mailing-list-unsubscribe';

const POST_UID = 'api::post.post';
const APPLICATION_UID = 'api::writer-application.writer-application';
const COMMENT_UID = 'api::article-comment.article-comment';
const LIKE_UID = 'api::article-like.article-like';
const SUBSCRIPTION_UID = 'api::mailing-list-subscription.mailing-list-subscription';
const WRITER_ROLES = new Set(['editor', 'admin', 'super-admin']);
const ADMIN_ROLES = new Set(['admin', 'super-admin']);
const WORKFLOW_STATUSES = new Set(['draft', 'pending-review', 'published', 'rejected', 'update-requested']);
const MAX_ARTICLE_IMAGE_SIZE = 8 * 1024 * 1024;
const MAX_WRITER_MOTIVATION_LENGTH = 5_000;
const MAX_WRITER_EXPERIENCE_LENGTH = 5_000;
const MAX_WRITER_PORTFOLIO_URL_LENGTH = 2_048;
const MAX_WRITER_TOPICS = 12;
const MAX_WRITER_TOPIC_LENGTH = 80;
const MAX_WRITER_REVIEW_NOTES_LENGTH = 3_000;
const MAX_WRITER_DECISION_HISTORY = 50;
const EMAIL_SEND_CONCURRENCY = 5;
const UNSUBSCRIBE_URL_PLACEHOLDER = '__TECH_DERBY_UNSUBSCRIBE_URL__';
const ARTICLE_IMAGE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};
const ARTICLE_CATEGORIES = new Set<string>(CMS_ARTICLE_CATEGORIES);
const ARTICLE_CONTENT_FORMATS = new Set(['markdown', 'html']);

const ARTICLE_HTML_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    'p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'sub', 'sup',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'blockquote', 'ul', 'ol', 'li', 'a', 'img', 'hr',
    'pre', 'code',
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
    'figure', 'figcaption', 'div', 'span',
  ],
  allowedAttributes: {
    a: ['href', 'target', 'rel', 'title'],
    img: ['src', 'alt', 'title', 'width', 'height', 'loading'],
    p: ['style'],
    h1: ['style'],
    h2: ['style'],
    h3: ['style'],
    h4: ['style'],
    h5: ['style'],
    h6: ['style'],
    span: ['style'],
    ol: ['start'],
    li: ['value'],
    th: ['colspan', 'rowspan', 'scope', 'style'],
    td: ['colspan', 'rowspan', 'style'],
    pre: ['data-language'],
    code: ['class'],
    figure: ['class'],
    div: ['class'],
  },
  allowedClasses: {
    code: [/^language-[a-zA-Z0-9_+#.-]+$/],
    figure: ['article-split', 'article-split-left', 'article-split-right'],
    div: ['tableWrapper'],
  },
  allowedStyles: {
    '*': {
      'text-align': [/^(left|right|center|justify)$/],
      color: [
        /^#[0-9a-f]{3,8}$/i,
        /^[a-z]{3,20}$/i,
        /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i,
      ],
      'background-color': [
        /^#[0-9a-f]{3,8}$/i,
        /^[a-z]{3,20}$/i,
        /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i,
      ],
      'font-family': [/^(Aptos|Arial|Calibri|Cambria|Courier New|Garamond|Georgia|Tahoma|Times New Roman|Trebuchet MS|Verdana)$/],
      'font-size': [/^\d{1,3}(?:\.\d+)?(?:px|pt|em|rem|%)$/],
      'font-weight': [/^(?:normal|bold|[1-9]00)$/],
      'line-height': [/^(?:normal|[0-3](?:\.\d+)?)$/],
    },
    img: {
      width: [/^\d+(?:\.\d+)?(?:px|%)$/],
      'max-width': [/^100%$/],
    },
  },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedSchemesByTag: {
    img: ['http', 'https'],
  },
  allowProtocolRelative: false,
  transformTags: {
    a: sanitizeHtml.simpleTransform('a', {
      target: '_blank',
      rel: 'noopener noreferrer',
    }),
    img: sanitizeHtml.simpleTransform('img', {
      loading: 'lazy',
    }),
  },
};

class InputError extends Error {}

function field(value: unknown) {
  return String(Array.isArray(value) ? value[0] ?? '' : value ?? '').trim();
}

function arrayField(value: unknown) {
  if (Array.isArray(value)) return value.map(field).filter(Boolean);
  const raw = field(value);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(field).filter(Boolean);
  } catch {
    // Fall through to comma-separated values.
  }
  return raw.split(',').map((item) => item.trim()).filter(Boolean);
}

function parseWriterApplication(body: Record<string, unknown> = {}) {
  const motivation = field(body.motivation);
  const experience = field(body.experience);
  const suppliedPortfolioUrl = field(body.portfolioUrl);
  const topics = [...new Map(
    arrayField(body.topics).map((topic) => [topic.toLowerCase(), topic]),
  ).values()];

  if (motivation.length < 50) throw new InputError('Tell us more about why you want to write (at least 50 characters).');
  if (motivation.length > MAX_WRITER_MOTIVATION_LENGTH) {
    throw new InputError(`Your motivation must be ${MAX_WRITER_MOTIVATION_LENGTH.toLocaleString()} characters or fewer.`);
  }
  if (experience.length > MAX_WRITER_EXPERIENCE_LENGTH) {
    throw new InputError(`Your experience must be ${MAX_WRITER_EXPERIENCE_LENGTH.toLocaleString()} characters or fewer.`);
  }
  if (suppliedPortfolioUrl.length > MAX_WRITER_PORTFOLIO_URL_LENGTH) {
    throw new InputError('The portfolio URL is too long.');
  }
  if (topics.length > MAX_WRITER_TOPICS) {
    throw new InputError(`Select no more than ${MAX_WRITER_TOPICS} topics.`);
  }
  if (topics.some((topic) => topic.length > MAX_WRITER_TOPIC_LENGTH)) {
    throw new InputError(`Each topic must be ${MAX_WRITER_TOPIC_LENGTH} characters or fewer.`);
  }

  let portfolioUrl = '';
  if (suppliedPortfolioUrl) {
    try {
      const parsed = new URL(suppliedPortfolioUrl);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Unsupported protocol');
      portfolioUrl = parsed.toString();
    } catch {
      throw new InputError('Enter a valid portfolio URL beginning with http:// or https://.');
    }
  }

  return { motivation, experience, portfolioUrl, topics };
}

function writerDecisionHistory(value: unknown) {
  return Array.isArray(value)
    ? value.filter((entry) => entry && typeof entry === 'object').slice(-MAX_WRITER_DECISION_HISTORY)
    : [];
}

function sanitiseArticleHtml(value: string) {
  return sanitizeHtml(value, ARTICLE_HTML_OPTIONS).trim();
}

function articleText(value: string) {
  return sanitizeHtml(value, { allowedTags: [], allowedAttributes: {} })
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeHtml(value: unknown) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function makeSlug(value: string) {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 90);
}

async function uniqueSlug(title: string) {
  const base = makeSlug(title) || `article-${Date.now()}`;
  let slug = base;
  let suffix = 2;
  while (await strapi.db.query(POST_UID).findOne({ where: { slug }, select: ['id'] })) {
    slug = `${base}-${suffix++}`;
  }
  return slug;
}

async function currentUser(ctx: any) {
  const userId = ctx.state.user?.id;
  if (!userId) return null;
  return (await strapi.db.connection('up_users').where({ id: userId }).first()) ?? null;
}

async function requireUser(ctx: any) {
  const user = await currentUser(ctx);
  if (!user) {
    ctx.unauthorized('You must be logged in.');
    return null;
  }
  return user;
}

async function requireWriter(ctx: any) {
  const user = await requireUser(ctx);
  if (!user) return null;
  const role = user.member_role;
  if (!WRITER_ROLES.has(role)) {
    ctx.forbidden('Approved writer access is required.');
    return null;
  }
  return user;
}

async function requireAdmin(ctx: any) {
  const user = await requireUser(ctx);
  if (!user) return null;
  const role = user.member_role;
  if (!ADMIN_ROLES.has(role)) {
    ctx.forbidden('Administrator access is required.');
    return null;
  }
  return user;
}

/**
 * Reconcile an approved writer application with the member's actual access.
 *
 * Writer applications and users live in separate tables. Keeping this operation
 * idempotent means an approved application can safely repair a previous partial
 * approval (for example, if the application update succeeded but the role update
 * did not). Existing admin and super-admin roles are never downgraded.
 */
async function ensureWriterAccess(userId: number) {
  const knex = strapi.db.connection;
  const member = await knex('up_users').where({ id: userId }).first('member_role');
  if (!member) return false;
  if (WRITER_ROLES.has(member.member_role)) return true;

  await knex('up_users')
    .where({ id: userId })
    .whereNotIn('member_role', [...WRITER_ROLES])
    .update({
      member_role: 'editor',
      updated_at: new Date().toISOString(),
    });

  const updatedMember = await knex('up_users').where({ id: userId }).first('member_role');
  return Boolean(updatedMember && WRITER_ROLES.has(updatedMember.member_role));
}

function displayName(user: any) {
  const first = user.firstName ?? user.first_name ?? '';
  const last = user.lastName ?? user.last_name ?? '';
  return `${first} ${last}`.trim() || user.username || 'Tech Derby Writer';
}

function uploadedImage(ctx: any) {
  const supplied = ctx.request.files?.featuredImage ?? ctx.request.files?.image ?? ctx.request.files?.files;
  return (Array.isArray(supplied) ? supplied[0] : supplied) as any;
}

function storeArticleImage(image: any) {
  if (!image) throw new InputError('Select a featured image.');
  const extension = ARTICLE_IMAGE_EXTENSIONS[String(image.mimetype ?? image.type ?? '')];
  if (!extension) throw new InputError('Only JPEG, PNG and WebP article images are allowed.');
  if (Number(image.size ?? 0) > MAX_ARTICLE_IMAGE_SIZE) throw new InputError('The featured image must be 8 MB or smaller.');
  const sourcePath = image.filepath ?? image.path;
  if (!sourcePath) throw new InputError('The uploaded image could not be read.');

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require('fs');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const path = require('path');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const crypto = require('crypto');
  const uploadDir = path.join(strapi.dirs.static.public, 'uploads', 'articles');
  fs.mkdirSync(uploadDir, { recursive: true });
  const filename = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${extension}`;
  const destination = path.join(uploadDir, filename);
  fs.copyFileSync(sourcePath, destination);
  return { publicPath: `/uploads/articles/${filename}`, destination };
}

function removeFile(destination?: string) {
  if (!destination) return;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require('fs');
  if (fs.existsSync(destination)) fs.unlinkSync(destination);
}

function removeOldImage(publicPath?: string | null) {
  if (!publicPath?.startsWith('/uploads/articles/')) return;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require('fs');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const path = require('path');
  const destination = path.join(strapi.dirs.static.public, 'uploads', 'articles', path.basename(publicPath));
  if (fs.existsSync(destination)) fs.unlinkSync(destination);
}

function parseArticle(body: Record<string, unknown> = {}) {
  const title = field(body.title);
  const excerpt = field(body.excerpt);
  const requestedFormat = field(body.contentFormat) || 'markdown';
  const contentFormat = ARTICLE_CONTENT_FORMATS.has(requestedFormat) ? requestedFormat : 'markdown';
  const rawContent = String(body.content ?? '').trim();
  const content = contentFormat === 'html' ? sanitiseArticleHtml(rawContent) : rawContent;
  const category = field(body.category) || 'Others';
  const tags = arrayField(body.tags).slice(0, 12);
  const hasArticleContent = contentFormat === 'html'
    ? Boolean(articleText(content) || /<img\b/i.test(content) || /<table\b/i.test(content))
    : Boolean(content);
  // A draft only needs a title so writers can save work in progress and return
  // later. Publication readiness is enforced when the article is submitted or
  // published, rather than while it is being drafted.
  if (!title) throw new InputError('Enter a title before saving your draft.');
  if (title.length > 200) throw new InputError('The title must be 200 characters or fewer.');
  if (excerpt.length > 600) throw new InputError('The excerpt must be 600 characters or fewer.');
  if (content.length > 250_000) throw new InputError('The article content is too large.');
  if (!ARTICLE_CATEGORIES.has(category)) throw new InputError('Select a valid article category.');
  return { title, excerpt, content, contentFormat, category, tags };
}

function validateArticleForPublication(article: any) {
  const contentFormat = ARTICLE_CONTENT_FORMATS.has(article?.contentFormat) ? article.contentFormat : 'markdown';
  const content = String(article?.content ?? '').trim();
  const hasArticleContent = contentFormat === 'html'
    ? Boolean(articleText(content) || /<img\b/i.test(content) || /<table\b/i.test(content))
    : Boolean(content);

  if (!field(article?.title) || !field(article?.excerpt) || !hasArticleContent) {
    throw new InputError('Title, excerpt and article content are required before submission.');
  }
  if (!publicImage(article)) throw new InputError('Select a featured image before submission.');
}

async function allArticleDocuments() {
  const documents = strapi.documents(POST_UID) as any;
  const [drafts, published] = await Promise.all([
    documents.findMany({ status: 'draft', populate: ['featuredImage'], sort: { updatedAt: 'desc' } }),
    documents.findMany({ status: 'published', populate: ['featuredImage'], sort: { updatedAt: 'desc' } }),
  ]);
  const versions = new Map<string, { draft?: any; published?: any }>();
  for (const article of published) {
    versions.set(article.documentId, { ...versions.get(article.documentId), published: article });
  }
  for (const article of drafts) {
    versions.set(article.documentId, { ...versions.get(article.documentId), draft: article });
  }

  return [...versions.values()].map(({ draft, published: publishedArticle }) => {
    const article = draft ?? publishedArticle;
    if (!draft || !publishedArticle) return article;

    // Engagement is recorded against the published row, while the dashboard
    // normally displays the editable draft row. Preserve the draft content but
    // surface the newest engagement totals from either document version.
    return {
      ...article,
      readCount: Math.max(Number(draft.readCount ?? 0), Number(publishedArticle.readCount ?? 0)),
      likeCount: Math.max(Number(draft.likeCount ?? 0), Number(publishedArticle.likeCount ?? 0)),
      commentCount: Math.max(Number(draft.commentCount ?? 0), Number(publishedArticle.commentCount ?? 0)),
    };
  });
}

function articleStats(articles: any[]) {
  const count = (status: string) => articles.filter((article) => (article.workflowStatus ?? 'draft') === status).length;
  const published = count('published');
  return {
    total: articles.length,
    draft: count('draft'),
    pendingReview: count('pending-review'),
    published,
    rejected: count('rejected'),
    updateRequested: count('update-requested'),
    totalReads: articles.reduce((sum, article) => sum + Number(article.readCount ?? 0), 0),
    totalLikes: articles.reduce((sum, article) => sum + Number(article.likeCount ?? 0), 0),
    totalComments: articles.reduce((sum, article) => sum + Number(article.commentCount ?? 0), 0),
    badges: [
      ...(articles.length >= 1 ? ['First Draft'] : []),
      ...(published >= 1 ? ['Published Voice'] : []),
      ...(published >= 5 ? ['Prolific Writer'] : []),
      ...(articles.reduce((sum, article) => sum + Number(article.readCount ?? 0), 0) >= 100 ? ['Read Magnet'] : []),
      ...(articles.reduce((sum, article) => sum + Number(article.likeCount ?? 0), 0) >= 10 ? ['Community Favourite'] : []),
    ],
  };
}

function publicImage(article: any) {
  if (article.featuredImageUrl) return article.featuredImageUrl;
  return article.featuredImage?.url ?? article.featuredImage?.data?.attributes?.url ?? '';
}

function serialiseArticle(article: any) {
  return {
    ...article,
    featuredImageUrl: publicImage(article),
    readCount: Number(article.readCount ?? 0),
    likeCount: Number(article.likeCount ?? 0),
    commentCount: Number(article.commentCount ?? 0),
  };
}

async function listWritersWithStats() {
  const writers = await strapi.db.connection('up_users')
    .whereIn('member_role', ['editor', 'admin', 'super-admin'])
    .select('id', 'username', 'first_name', 'last_name', 'email', 'member_role', 'created_at', 'updated_at')
    .orderBy('updated_at', 'desc');

  const articles = await allArticleDocuments();
  const comments = await strapi.db.query(COMMENT_UID).findMany({
    select: ['id', 'userId', 'postDocumentId'],
  });

  return writers.map((writer: any) => {
    const fullName = `${writer.first_name ?? ''} ${writer.last_name ?? ''}`.trim() || writer.username;
    const writerArticles = articles.filter((article) => Number(article.authorUserId) === Number(writer.id));
    const publishedArticles = writerArticles.filter((article) => article.workflowStatus === 'published');
    const pendingArticles = writerArticles.filter((article) => article.workflowStatus === 'pending-review');
    const writerComments = comments.filter((comment: any) => Number(comment.userId) === Number(writer.id));

    return {
      id: writer.id,
      username: writer.username,
      fullName,
      email: writer.email,
      memberRole: writer.member_role,
      createdAt: writer.created_at,
      updatedAt: writer.updated_at,
      stats: {
        articles: writerArticles.length,
        published: publishedArticles.length,
        pending: pendingArticles.length,
        totalReads: writerArticles.reduce((sum, article) => sum + Number(article.readCount ?? 0), 0),
        totalLikes: writerArticles.reduce((sum, article) => sum + Number(article.likeCount ?? 0), 0),
        totalComments: writerArticles.reduce((sum, article) => sum + Number(article.commentCount ?? 0), 0),
        commentsWritten: writerComments.length,
      },
      latestArticle: writerArticles
        .slice()
        .sort((first, second) => new Date(second.updatedAt ?? 0).getTime() - new Date(first.updatedAt ?? 0).getTime())[0] ?? null,
    };
  });
}

async function sendWriterApplicationDecisionEmail(application: any) {
  const email = field(application.email).toLowerCase();
  const status = field(application.status);
  if (!email || !['approved', 'rejected'].includes(status)) return;

  const approved = status === 'approved';
  const frontendUrl = (process.env.PUBLIC_FRONTEND_URL ?? 'http://localhost:3000').replace(/\/$/, '');
  const applicationUrl = `${frontendUrl}/dashboard/${approved ? 'articles' : 'writer-application'}`;
  const name = field(application.name) || 'Tech Derby member';
  const reviewNotes = field(application.reviewNotes);
  const heading = approved ? 'Your writer application has been approved' : 'An update on your writer application';
  const summary = approved
    ? 'You now have writer access and can create, edit and submit articles for The Wire.'
    : 'Your application was not approved on this occasion. You can review the feedback and submit an updated application.';
  const action = approved ? 'Open the Articles workspace' : 'Review and update your application';
  const notesMarkup = reviewNotes
    ? `<div style="margin:22px 0;padding:18px;border-left:4px solid #0ea5e9;background:#f1f5f9;color:#334155;"><strong>Review feedback</strong><p style="margin:8px 0 0;white-space:pre-line;">${escapeHtml(reviewNotes)}</p></div>`
    : '';
  const html = `<!doctype html><html><body style="margin:0;background:#eef2f7;font-family:Arial,sans-serif;"><table width="100%" cellpadding="0" cellspacing="0" style="padding:28px 12px;background:#eef2f7;"><tr><td align="center"><table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:18px;overflow:hidden;"><tr><td style="height:5px;background:#0ea5e9"></td></tr><tr><td style="padding:28px 36px;background:#0f172a;color:#fff;font-size:24px;font-weight:800;">Tech Derby <span style="color:#38bdf8;">The Wire</span></td></tr><tr><td style="padding:36px;"><p style="margin:0 0 12px;color:#64748b;">Hello ${escapeHtml(name)},</p><h1 style="margin:0;color:#0f172a;font-size:28px;line-height:35px;">${escapeHtml(heading)}</h1><p style="margin:18px 0;color:#475569;font-size:16px;line-height:25px;">${escapeHtml(summary)}</p>${notesMarkup}<a href="${escapeHtml(applicationUrl)}" style="display:inline-block;padding:13px 22px;border-radius:9px;background:#f97316;color:#fff;text-decoration:none;font-weight:800;">${escapeHtml(action)} &rarr;</a></td></tr><tr><td style="padding:22px 36px;background:#0f172a;color:#94a3b8;font-size:12px;">This is a service message about your Tech Derby writer application.</td></tr></table></td></tr></table></body></html>`;
  const text = `Hello ${name},\n\n${heading}\n\n${summary}${reviewNotes ? `\n\nReview feedback:\n${reviewNotes}` : ''}\n\n${action}: ${applicationUrl}`;

  await sendEmail(strapi, {
    from: process.env.SMTP_FROM ?? 'Tech Derby <hello@techderby.org>',
    to: email,
    subject: heading,
    html,
    text,
  });
}

async function sendAuthorPublishedEmail(article: any, trx: any, notificationId: string) {
  if (!article?.authorUserId) return;
  const writer = await strapi.db.connection('up_users').where({ id: article.authorUserId }).first();
  if (!writer?.email) {
    strapi.log.warn(`[editorial] Article ${article.documentId} published but its author has no email address.`);
    return;
  }
  const name = field(writer.first_name) || field(writer.username) || 'Tech Derby writer';
  const frontendUrl = (process.env.PUBLIC_FRONTEND_URL ?? 'http://localhost:3000').replace(/\/$/, '');
  const link = `${frontendUrl}/wire/${encodeURIComponent(article.slug)}`;
  const heading = 'Congratulations! Your article is published';
  const summary = `Your article, “${article.title}”, is now live on The Wire. Thank you for sharing your knowledge with the Tech Derby community.`;
  await enqueueEmail({
    from: process.env.SMTP_FROM ?? 'Tech Derby <hello@techderby.org>',
    to: writer.email,
    subject: heading,
    text: `Hello ${name},\n\n${heading}\n\n${summary}\n\nRead and share your article: ${link}`,
    html: `<!doctype html><html><body style="margin:0;background:#eef2f7;font-family:Arial,sans-serif;"><div style="max-width:600px;margin:28px auto;background:#fff;border-radius:18px;overflow:hidden;"><div style="padding:28px 36px;background:#0f172a;color:#fff;font-size:24px;font-weight:800;">Tech Derby <span style="color:#38bdf8;">The Wire</span></div><div style="padding:36px;"><p>Hello ${escapeHtml(name)},</p><h1 style="color:#0f172a;font-size:28px;">${heading}</h1><p style="color:#475569;line-height:25px;">${escapeHtml(summary)}</p><a href="${escapeHtml(link)}" style="display:inline-block;padding:13px 22px;border-radius:9px;background:#f97316;color:#fff;text-decoration:none;font-weight:800;">Read and share your article &rarr;</a></div><div style="padding:22px 36px;background:#0f172a;color:#94a3b8;font-size:12px;">This is a service message about your Tech Derby article.</div></div></body></html>`,
  }, `${notificationId}:author`, trx, undefined, article.documentId);
}

async function sendArticlePublishedEmail(article: any, trx: any, notificationId: string) {
  if (article.mailingListNotifiedAt) return;
  const shared = Boolean(process.env.EMAIL_SERVICE_URL);
  const subscribers = shared ? [] : await strapi.db.query(SUBSCRIPTION_UID).findMany({
    select: ['id', 'email'],
    where: { subscriptionStatus: 'subscribed' },
  });
  const recipients = [
    ...new Map(
      subscribers
        .map((row: any) => ({ id: Number(row.id), email: field(row.email).toLowerCase() }))
        .filter((recipient: MailingListRecipient) => Number.isInteger(recipient.id) && recipient.id > 0 && Boolean(recipient.email))
        .map((recipient: MailingListRecipient) => [recipient.email, recipient]),
    ).values(),
  ] as MailingListRecipient[];
  if (!shared && !recipients.length) return;

  const frontendUrl = (process.env.PUBLIC_FRONTEND_URL ?? 'http://localhost:3000').replace(/\/$/, '');
  const link = `${frontendUrl}/wire/${article.slug}`;
  const image = publicImage(article);
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require('fs');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const path = require('path');
  const attachments: any[] = [];
  const logoPath = path.join(strapi.dirs.static.public, 'techderbywhitelogo.webp');
  let logoMarkup = 'Tech Derby <span style="color:#38bdf8;">The Wire</span>';
  if (fs.existsSync(logoPath)) {
    attachments.push({ filename: 'techderby-logo.webp', path: logoPath, cid: 'wire-logo', contentType: 'image/webp' });
    logoMarkup = '<img src="cid:wire-logo" width="150" alt="Tech Derby" style="display:block;width:150px;max-width:100%;height:auto;border:0;">';
  }
  let articleImage = image.startsWith('/') ? `${(process.env.PUBLIC_BACKEND_URL ?? 'http://localhost:1337').replace(/\/$/, '')}${image}` : image;
  if (image.startsWith('/uploads/articles/')) {
    const localImage = path.join(strapi.dirs.static.public, 'uploads', 'articles', path.basename(image));
    if (fs.existsSync(localImage)) {
      attachments.push({ filename: path.basename(image), path: localImage, cid: 'wire-featured-image' });
      articleImage = 'cid:wire-featured-image';
    }
  }
  const html = `<!doctype html><html><body style="margin:0;background:#eef2f7;font-family:Arial,sans-serif;"><table width="100%" cellpadding="0" cellspacing="0" style="padding:28px 12px;background:#eef2f7;"><tr><td align="center"><table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:18px;overflow:hidden;"><tr><td style="height:5px;background:#0ea5e9"></td></tr><tr><td style="padding:28px 36px;background:#0f172a;color:#fff;font-size:24px;font-weight:800;">${logoMarkup}</td></tr>${articleImage ? `<tr><td><img src="${escapeHtml(articleImage)}" alt="" width="600" style="display:block;width:100%;height:auto;max-height:320px;object-fit:cover;"></td></tr>` : ''}<tr><td style="padding:36px;"><p style="margin:0 0 10px;color:#0284c7;font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:1.5px;">New on The Wire</p><h1 style="margin:0;color:#0f172a;font-size:32px;line-height:39px;">${escapeHtml(article.title)}</h1><p style="margin:18px 0 8px;color:#64748b;font-size:13px;">By ${escapeHtml(article.author)}</p><p style="margin:12px 0 24px;color:#475569;font-size:16px;line-height:25px;">${escapeHtml(article.excerpt)}</p><a href="${escapeHtml(link)}" style="display:inline-block;padding:14px 24px;border-radius:9px;background:#f97316;color:#fff;text-decoration:none;font-weight:800;">Read the article &rarr;</a></td></tr><tr><td style="padding:24px 36px;background:#0f172a;color:#94a3b8;font-size:12px;">You received this because you joined the Tech Derby mailing list. <a href="${UNSUBSCRIBE_URL_PLACEHOLDER}" style="color:#38bdf8;text-decoration:none;">Unsubscribe</a>.</td></tr></table></td></tr></table></body></html>`;
  const text = `New on The Wire: ${article.title}\n\n${article.excerpt}\n\nRead: ${link}\n\nUnsubscribe: ${UNSUBSCRIBE_URL_PLACEHOLDER}`;
  const from = process.env.SMTP_FROM ?? 'Tech Derby <hello@techderby.org>';
  let queued = shared ? await enqueueCampaign(trx, {
    from, subject: `New on The Wire: ${article.title}`, html, text, attachments,
  }, null, article.documentId) : 0;
  if (shared && !queued) return;
  for (let index = 0; index < recipients.length; index += EMAIL_SEND_CONCURRENCY) {
    const batch = recipients.slice(index, index + EMAIL_SEND_CONCURRENCY);
    const results = await Promise.allSettled(batch.map((recipient) => {
      const links = unsubscribeLinks(recipient);
      return enqueueEmail({
        from,
        to: recipient.email,
        subject: `New on The Wire: ${article.title}`,
        html: html.split(UNSUBSCRIBE_URL_PLACEHOLDER).join(links.confirmation),
        text: text.split(UNSUBSCRIBE_URL_PLACEHOLDER).join(links.confirmation),
        attachments,
        headers: unsubscribeHeaders(recipient),
      }, `${notificationId}:subscriber:${recipient.id}`, trx, recipient.id, article.documentId);
    }));
    results.forEach((result) => {
      if (result.status === 'fulfilled') queued += 1;
      else throw result.reason;
    });
  }
  if (!queued) throw new Error('Article notifications could not be queued for active subscribers.');
  // This timestamp records durable scheduling, not confirmed inbox delivery.
  await strapi.db.query(POST_UID).update({
    where: { id: article.id },
    data: { mailingListNotifiedAt: new Date().toISOString() },
  });
}

export default {
  async publicArticles(ctx: any) {
    const documents = strapi.documents(POST_UID) as any;
    const articles = await documents.findMany({
      status: 'published',
      filters: { workflowStatus: 'published' },
      populate: ['featuredImage'],
      sort: { publishedAt: 'desc' },
    });
    ctx.body = { data: articles.map(serialiseArticle) };
  },

  async publicArticle(ctx: any) {
    const slug = field(ctx.params?.slug);
    const documents = strapi.documents(POST_UID) as any;
    const articles = await documents.findMany({
      status: 'published',
      filters: { slug, workflowStatus: 'published' },
      populate: ['featuredImage'],
      limit: 1,
    });
    if (!articles[0]) return ctx.notFound('Article not found.');
    ctx.body = { data: serialiseArticle(articles[0]) };
  },

  async recordRead(ctx: any) {
    const documentId = field(ctx.params?.documentId);
    const knex = strapi.db.connection;
    await knex('insights').where({ document_id: documentId }).whereNotNull('published_at').increment('read_count', 1);
    const row = await knex('insights').where({ document_id: documentId }).whereNotNull('published_at').first('read_count');
    ctx.body = { readCount: Number(row?.read_count ?? 0) };
  },

  async comments(ctx: any) {
    const documentId = field(ctx.params?.documentId);
    const comments = await strapi.db.query(COMMENT_UID).findMany({
      where: { postDocumentId: documentId, approved: true },
      select: ['id', 'name', 'content', 'createdAt'],
      orderBy: { createdAt: 'asc' },
    });
    ctx.body = { data: comments };
  },

  async addComment(ctx: any) {
    const documentId = field(ctx.params?.documentId);
    const name = field(ctx.request.body?.name);
    const email = field(ctx.request.body?.email).toLowerCase();
    const content = field(ctx.request.body?.content);
    if (!name || !content) return ctx.badRequest('Name and comment are required.');
    if (name.length > 100 || content.length > 3000) return ctx.badRequest('The comment is too long.');
    const user = await currentUser(ctx);
    const created = await strapi.db.query(COMMENT_UID).create({
      data: { postDocumentId: documentId, userId: user?.id ?? null, name, email: email || null, content, approved: true },
    });
    const knex = strapi.db.connection;
    await knex('insights').where({ document_id: documentId }).whereNotNull('published_at').increment('comment_count', 1);
    ctx.status = 201;
    ctx.body = { data: { id: created.id, name: created.name, content: created.content, createdAt: created.createdAt } };
  },

  async toggleLike(ctx: any) {
    const documentId = field(ctx.params?.documentId);
    const voterToken = field(ctx.request.body?.voterToken).slice(0, 120);
    if (!voterToken) return ctx.badRequest('A voter token is required.');
    const user = await currentUser(ctx);
    const existing = await strapi.db.query(LIKE_UID).findOne({ where: { postDocumentId: documentId, voterToken } });
    const knex = strapi.db.connection;
    let liked = false;
    if (existing) {
      await strapi.db.query(LIKE_UID).delete({ where: { id: existing.id } });
      await knex('insights').where({ document_id: documentId }).whereNotNull('published_at').where('like_count', '>', 0).decrement('like_count', 1);
    } else {
      await strapi.db.query(LIKE_UID).create({ data: { postDocumentId: documentId, voterToken, userId: user?.id ?? null } });
      await knex('insights').where({ document_id: documentId }).whereNotNull('published_at').increment('like_count', 1);
      liked = true;
    }
    const row = await knex('insights').where({ document_id: documentId }).whereNotNull('published_at').first('like_count');
    ctx.body = { liked, likeCount: Number(row?.like_count ?? 0) };
  },

  async applicationStatus(ctx: any) {
    const user = await requireUser(ctx);
    if (!user) return;
    const application = await strapi.db.query(APPLICATION_UID).findOne({ where: { userId: user.id } });

    // Self-heal applications that were approved without the corresponding user
    // role being persisted. This also repairs users affected before this fix.
    if (application?.status === 'approved' && !WRITER_ROLES.has(user.member_role)) {
      try {
        const accessGranted = await ensureWriterAccess(user.id);
        if (!accessGranted) {
          strapi.log.error(`[editorial] Approved writer ${user.id} could not be granted writer access.`);
          return ctx.internalServerError('Your application is approved, but writer access could not be granted. Please contact an administrator.');
        }
      } catch (error) {
        strapi.log.error(`[editorial] Failed to reconcile writer access for user ${user.id}`, error);
        return ctx.internalServerError('Your application is approved, but writer access could not be granted. Please contact an administrator.');
      }
    }

    ctx.set('Cache-Control', 'private, no-store');
    ctx.body = { data: application };
  },

  activateWriterAccess,

  async applyWriter(ctx: any) {
    const user = await requireUser(ctx);
    if (!user) return;
    const role = user.member_role;
    if (WRITER_ROLES.has(role)) return ctx.badRequest('You already have writer access.');
    const existing = await strapi.db.query(APPLICATION_UID).findOne({ where: { userId: user.id } });
    if (existing?.status === 'pending' || existing?.status === 'approved') return ctx.badRequest('You already have an active writer application.');

    let input: ReturnType<typeof parseWriterApplication>;
    try {
      input = parseWriterApplication(ctx.request.body ?? {});
    } catch (error) {
      if (error instanceof InputError) return ctx.badRequest(error.message);
      throw error;
    }
    const decisionHistory = writerDecisionHistory(existing?.decisionHistory);
    if (
      existing?.status === 'rejected'
      && existing.reviewedAt
      && !decisionHistory.some((decision: any) => decision.reviewedAt === existing.reviewedAt)
    ) {
      decisionHistory.push({
        status: 'rejected',
        reviewNotes: existing.reviewNotes || null,
        reviewedAt: existing.reviewedAt,
        reviewedByUserId: existing.reviewedByUserId || null,
      });
    }
    const data = {
      userId: user.id,
      name: displayName(user),
      email: user.email,
      motivation: input.motivation,
      experience: input.experience || null,
      portfolioUrl: input.portfolioUrl || null,
      topics: input.topics,
      status: 'pending',
      decisionHistory: decisionHistory.slice(-MAX_WRITER_DECISION_HISTORY),
      reviewNotes: null,
      reviewedAt: null,
      reviewedByUserId: null,
    };
    const application = existing
      ? await strapi.db.query(APPLICATION_UID).update({ where: { id: existing.id }, data })
      : await strapi.db.query(APPLICATION_UID).create({ data });
    ctx.status = 201;
    ctx.body = { data: application };
  },

  async myArticles(ctx: any) {
    const user = await requireWriter(ctx);
    if (!user) return;
    const articles = (await allArticleDocuments()).filter((article) => Number(article.authorUserId) === Number(user.id));
    ctx.body = { data: articles.map(serialiseArticle), stats: articleStats(articles) };
  },

  async createArticle(ctx: any) {
    const user = await requireWriter(ctx);
    if (!user) return;
    let stored: any;
    try {
      const input = parseArticle(ctx.request.body);
      if (uploadedImage(ctx)) stored = storeArticleImage(uploadedImage(ctx));
      const documents = strapi.documents(POST_UID) as any;
      const article = await documents.create({
        status: 'draft',
        data: {
          ...input,
          slug: await uniqueSlug(input.title),
          featuredImageUrl: stored?.publicPath ?? null,
          author: displayName(user),
          authorUserId: user.id,
          workflowStatus: 'draft',
          readCount: 0,
          likeCount: 0,
          commentCount: 0,
        },
      });
      ctx.status = 201;
      ctx.body = { data: serialiseArticle(article) };
    } catch (error) {
      removeFile(stored?.destination);
      if (error instanceof InputError) return ctx.badRequest(error.message);
      strapi.log.error('[editorial] Failed to create article', error);
      return ctx.internalServerError('The article could not be created.');
    }
  },

  async uploadArticleAssets(ctx: any) {
    if (!(await requireWriter(ctx))) return;
    const supplied = ctx.request.files?.files ?? ctx.request.files?.['files[]'] ?? ctx.request.files?.file;
    const files = Array.isArray(supplied) ? supplied : supplied ? [supplied] : [];
    if (!files.length) return ctx.badRequest("Upload images using the 'files' form-data field.");
    if (files.length > 10) return ctx.badRequest('A maximum of 10 inline images can be uploaded at once.');

    const stored: Array<{ publicPath: string; destination: string }> = [];
    try {
      for (const file of files) stored.push(storeArticleImage(file));
      ctx.status = 201;
      ctx.body = { data: stored.map((item) => item.publicPath) };
    } catch (error) {
      stored.forEach((item) => removeFile(item.destination));
      if (error instanceof InputError) return ctx.badRequest(error.message);
      strapi.log.error('[editorial] Failed to upload inline article images', error);
      return ctx.internalServerError('The inline images could not be uploaded.');
    }
  },

  async updateArticle(ctx: any) {
    const user = await requireWriter(ctx);
    if (!user) return;
    const documentId = field(ctx.params?.documentId);
    const documents = strapi.documents(POST_UID) as any;
    const existing = await documents.findOne({ documentId, status: 'draft' }) ?? await documents.findOne({ documentId, status: 'published' });
    if (!existing) return ctx.notFound('Article not found.');
    const role = user.member_role;
    if (!ADMIN_ROLES.has(role) && Number(existing.authorUserId) !== Number(user.id)) return ctx.forbidden('You can only edit your own articles.');

    let stored: any;
    try {
      const input = parseArticle(ctx.request.body);
      if (uploadedImage(ctx)) stored = storeArticleImage(uploadedImage(ctx));
      const updated = await documents.update({
        documentId,
        data: {
          ...input,
          slug: existing.slug,
          featuredImageUrl: stored?.publicPath ?? existing.featuredImageUrl,
          author: existing.author,
          authorUserId: existing.authorUserId,
          workflowStatus: 'draft',
          reviewNotes: null,
          mailingListNotifiedAt: existing.mailingListNotifiedAt ?? null,
        },
      });
      if (stored) removeOldImage(existing.featuredImageUrl);
      ctx.body = { data: serialiseArticle(updated) };
    } catch (error) {
      removeFile(stored?.destination);
      if (error instanceof InputError) return ctx.badRequest(error.message);
      strapi.log.error('[editorial] Failed to update article', error);
      return ctx.internalServerError('The article could not be updated.');
    }
  },

  async submitArticle(ctx: any) {
    const user = await requireWriter(ctx);
    if (!user) return;
    const documentId = field(ctx.params?.documentId);
    const documents = strapi.documents(POST_UID) as any;
    const existing = await documents.findOne({ documentId, status: 'draft', populate: ['featuredImage'] });
    if (!existing) return ctx.notFound('Article not found.');
    const role = user.member_role;
    if (!ADMIN_ROLES.has(role) && Number(existing.authorUserId) !== Number(user.id)) return ctx.forbidden('You can only submit your own articles.');
    try {
      validateArticleForPublication(existing);
    } catch (error) {
      if (error instanceof InputError) return ctx.badRequest(error.message);
      throw error;
    }
    const updated = await documents.update({ documentId, data: { workflowStatus: 'pending-review', reviewNotes: null } });
    ctx.body = { data: serialiseArticle(updated) };
  },

  async adminOverview(ctx: any) {
    if (!(await requireAdmin(ctx))) return;
    const articles = await allArticleDocuments();
    const applications = await strapi.db.query(APPLICATION_UID).findMany({ orderBy: { createdAt: 'desc' } });
    const writerRows = await strapi.db.connection('up_users').where({ member_role: 'editor' }).select('id');
    ctx.body = {
      stats: { ...articleStats(articles), writers: writerRows.length, pendingWriters: applications.filter((item: any) => item.status === 'pending').length },
      pendingApplications: applications.filter((item: any) => item.status === 'pending'),
      pendingArticles: articles.filter((item) => item.workflowStatus === 'pending-review').map(serialiseArticle),
      articles: articles.map(serialiseArticle),
    };
  },

  async adminWriters(ctx: any) {
    if (!(await requireAdmin(ctx))) return;
    const writers = await listWritersWithStats();
    ctx.body = { data: writers };
  },

  async reviewApplication(ctx: any) {
    const admin = await requireAdmin(ctx);
    if (!admin) return;
    const id = Number(ctx.params?.id);
    const status = field(ctx.request.body?.status);
    const reviewNotes = field(ctx.request.body?.reviewNotes);
    if (!Number.isInteger(id) || id <= 0) return ctx.badRequest('Invalid writer application.');
    if (!['approved', 'rejected'].includes(status)) return ctx.badRequest('Status must be approved or rejected.');
    if (reviewNotes.length > MAX_WRITER_REVIEW_NOTES_LENGTH) {
      return ctx.badRequest(`Review notes must be ${MAX_WRITER_REVIEW_NOTES_LENGTH.toLocaleString()} characters or fewer.`);
    }
    if (status === 'rejected' && reviewNotes.length < 10) {
      return ctx.badRequest('Add at least 10 characters of feedback before rejecting an application.');
    }
    const application = await strapi.db.query(APPLICATION_UID).findOne({ where: { id } });
    if (!application) return ctx.notFound('Application not found.');
    if (application.status !== 'pending') return ctx.badRequest('Only pending writer applications can be reviewed.');

    const reviewedAt = new Date().toISOString();
    const decisionHistory = [
      ...writerDecisionHistory(application.decisionHistory),
      {
        status,
        reviewNotes: reviewNotes || null,
        reviewedAt,
        reviewedByUserId: admin.id,
      },
    ].slice(-MAX_WRITER_DECISION_HISTORY);

    let updated: any;
    try {
      updated = await strapi.db.transaction(async ({ trx }: any) => {
        const applicationUpdate = await strapi.db.query(APPLICATION_UID).update({
          where: { id, status: 'pending' },
          data: {
            status,
            reviewNotes: reviewNotes || null,
            reviewedAt,
            reviewedByUserId: admin.id,
            decisionHistory,
          },
        });
        if (!applicationUpdate) throw new InputError('This writer application has already been reviewed.');

        if (status === 'approved') {
          const member = await strapi.db.connection('up_users').transacting(trx).where({ id: application.userId }).first('member_role');
          if (!member) throw new Error(`Writer applicant ${application.userId} no longer exists.`);
          if (!WRITER_ROLES.has(member.member_role)) {
            const changed = await strapi.db.connection('up_users').transacting(trx).where({ id: application.userId }).update({
              member_role: 'editor',
              updated_at: reviewedAt,
            });
            if (changed !== 1) throw new Error(`Writer access could not be granted to user ${application.userId}.`);
          }
        }

        return applicationUpdate;
      });
    } catch (error) {
      if (error instanceof InputError) return ctx.badRequest(error.message);
      strapi.log.error(`[editorial] Failed to review writer application ${id}`, error);
      return ctx.internalServerError('The writer application could not be reviewed.');
    }

    if (status === 'approved') {
      try {
        const accessGranted = await ensureWriterAccess(application.userId);
        if (!accessGranted) {
          strapi.log.error(`[editorial] Application ${id} was approved but writer access was not persisted for user ${application.userId}.`);
          return ctx.internalServerError('The application was approved, but writer access could not be granted. Ask the member to retry from their writer application page.');
        }
      } catch (error) {
        strapi.log.error(`[editorial] Application ${id} was approved but writer access reconciliation failed`, error);
        return ctx.internalServerError('The application was approved, but writer access could not be granted. Ask the member to retry from their writer application page.');
      }
    }

    try {
      await sendWriterApplicationDecisionEmail(updated);
    } catch (error) {
      strapi.log.error(`[editorial] Writer application ${id} was reviewed but the applicant notification failed`, error);
    }
    ctx.body = { data: updated };
  },

  async reviewArticle(ctx: any) {
    if (!(await requireAdmin(ctx))) return;
    const documentId = field(ctx.params?.documentId);
    const status = field(ctx.request.body?.status);
    const reviewNotes = field(ctx.request.body?.reviewNotes);
    if (!WORKFLOW_STATUSES.has(status) || status === 'draft') return ctx.badRequest('Invalid review status.');
    const documents = strapi.documents(POST_UID) as any;
    const existing = await documents.findOne({ documentId, status: 'draft', populate: ['featuredImage'] });
    if (!existing) return ctx.notFound('Article not found.');
    if (status === 'published' && existing.workflowStatus === 'published') {
      return ctx.badRequest('This article is already published and has no pending revision.');
    }
    if (status === 'published') {
      try {
        validateArticleForPublication(existing);
      } catch (error) {
        if (error instanceof InputError) return ctx.badRequest(error.message);
        throw error;
      }
    }

    const result = await strapi.db.transaction(async ({ trx }: any) => {
      const updated = await documents.update({
        documentId,
        data: {
          workflowStatus: status,
          reviewNotes: reviewNotes || null,
          mailingListNotifiedAt: status === 'published' ? null : existing.mailingListNotifiedAt ?? null,
        },
      });
      if (status !== 'published') {
        return serialiseArticle(updated);
      }

      await documents.publish({ documentId });
      const published = await documents.findOne({ documentId, status: 'published', populate: ['featuredImage'] });

      // Content publication and all recipient jobs commit together. No SMTP runs
      // in this request; queue insertion failures roll publication back.
      const notificationId = `article:${documentId}:${randomUUID()}`;
      await sendAuthorPublishedEmail(published, trx, notificationId);
      await sendArticlePublishedEmail(published, trx, notificationId);
      return serialiseArticle(published);
    });
    ctx.body = { data: result };
  },

  async unpublishArticle(ctx: any) {
    if (!(await requireAdmin(ctx))) return;
    const documentId = field(ctx.params?.documentId);
    const documents = strapi.documents(POST_UID) as any;
    const existing = await documents.findOne({ documentId, status: 'published', populate: ['featuredImage'] });
    if (!existing) return ctx.notFound('Published article not found.');

    const updated = await strapi.db.transaction(async () => {
      const draft = await documents.findOne({ documentId, status: 'draft', populate: ['featuredImage'] });
      // Keep a real pending revision, but repair an empty/stale draft from the
      // published copy before Strapi removes that copy during unpublication.
      const source = draft && draft.workflowStatus !== 'published' && field(draft.content)
        ? draft : existing;
      const data: Record<string, any> = {};
      for (const key of ['title', 'slug', 'content', 'contentFormat', 'author', 'authorUserId',
        'excerpt', 'tags', 'category', 'featuredImageUrl', 'reviewNotes', 'mailingListNotifiedAt']) {
        if (source[key] !== undefined) data[key] = source[key];
      }
      if (source.featuredImage !== undefined) data.featuredImage = source.featuredImage?.id ?? null;
      for (const key of ['readCount', 'likeCount', 'commentCount']) {
        data[key] = Math.max(Number(existing[key] ?? 0), Number(draft?.[key] ?? 0));
      }
      // Unpublished content remains a Strapi draft, but re-enters editorial review.
      data.workflowStatus = 'pending-review';
      await documents.update({ documentId, status: 'draft', data });
      await documents.unpublish({ documentId });
      return documents.findOne({ documentId, status: 'draft', populate: ['featuredImage'] });
    });
    ctx.body = { data: serialiseArticle(updated) };
  },

  async deleteArticle(ctx: any) {
    if (!(await requireAdmin(ctx))) return;
    const documentId = field(ctx.params?.documentId);
    const documents = strapi.documents(POST_UID) as any;
    const existing = await documents.findOne({ documentId, status: 'draft', populate: ['featuredImage'] })
      ?? await documents.findOne({ documentId, status: 'published', populate: ['featuredImage'] });
    if (!existing) return ctx.notFound('Article not found.');

    removeOldImage(existing.featuredImageUrl);

    try {
      await documents.delete({ documentId });
    } catch {
      await strapi.db.connection('insights').where({ document_id: documentId }).delete();
    }

    ctx.body = { success: true };
  },
};
