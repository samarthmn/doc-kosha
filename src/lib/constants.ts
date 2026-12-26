export const STORAGE_BUCKET_NAME = "documents";
export const CONVERTED_STORAGE_BUCKET_NAME = "converted-documents";
export const BRANDING_ASSETS_BUCKET_NAME = "branding-assets";
export const DATA_ROOM_STORAGE_BUCKET_NAME = "data-room";
export const DATA_ROOM_CONVERTED_BUCKET_NAME = "converted-data-room";

// Supported file extensions per product docs
const SUPPORTED_TEXT_EXTENSIONS = [
  "pdf",
  "pptx",
  "docx",
  "xlsx",
  "xlsm",
  "csv",
  "md",
] as const;

const SUPPORTED_IMAGE_EXTENSIONS = ["jpg", "jpeg", "png", "webp"] as const;

const SUPPORTED_VIDEO_EXTENSIONS = [
  "mp4",
  "mov",
  "avi",
  "mkv",
  "webm",
] as const;

const SUPPORTED_AUDIO_EXTENSIONS = ["mp3", "wav", "ogg", "aac"] as const;

export const ALL_SUPPORTED_EXTENSIONS = [
  ...SUPPORTED_TEXT_EXTENSIONS,
  ...SUPPORTED_IMAGE_EXTENSIONS,
  ...SUPPORTED_VIDEO_EXTENSIONS,
  ...SUPPORTED_AUDIO_EXTENSIONS,
] as const;

const SUPPORTED_UPLOAD_EXTENSION_SET: ReadonlySet<string> = new Set(
  ALL_SUPPORTED_EXTENSIONS,
);

export const isSupportedUploadExtension = (extension: string): boolean =>
  SUPPORTED_UPLOAD_EXTENSION_SET.has(
    extension.trim().toLowerCase().replace(/^\./, ""),
  );

export const BRANDING_LOGO_MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024; // 2MB
export const TESTIMONIAL_HEADSHOT_MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024; // 2MB

// The most files one request to /api/documents/versioning/conflicts checks. A
// larger upload is checked in parts.
export const UPLOAD_NAME_CHECK_MAX_FILES = 500;

export const PUBLIC_FEEDBACK_SUBMISSION_MAX_CHARS = 10_000;

// office-core wasm guards inputs at 50 MiB before copying into wasm memory.
// pdf-core permits larger csv/md inputs, but 50 MiB is the uniform product cap.
export const DOCUMENT_CONVERSION_MAX_INPUT_BYTES = 50 * 1024 * 1024;
// Match office-core's 50 MiB pre-copy guard. This intentionally replaces the
// former 20 MiB rollout setting now that the engine is always enabled.
export const OFFICE_ENGINE_MAX_INPUT_BYTES = 50 * 1024 * 1024;
// Existing PDFs and completed converted assets can be processed one at a time
// within the larger app/package PDF envelope. New conversion inputs use the
// uniform product limit above.
export const PDF_PROCESSING_MAX_INPUT_BYTES = 100 * 1024 * 1024;
export const PDF_MERGE_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
export const DATA_ROOM_ZIP_MAX_DOCUMENTS = 100;
export const DATA_ROOM_ZIP_MAX_INPUT_BYTES = 500 * 1024 * 1024;
// Vercel's writable /tmp is at most 500 MB. Only pre-response transforms use
// it; raw assets stream directly and retain the larger overall ZIP envelope.
export const DATA_ROOM_ZIP_MAX_STAGED_TRANSFORM_BYTES = 450 * 1024 * 1024;
// One app instance admits at most 32 distinct pending document jobs. With two
// active workers this allows a short burst without permitting unbounded memory
// growth or multi-minute queue latency.
export const DOCUMENT_PROCESSING_MAX_PENDING_TASKS = 32;
// Aggregate attempt budget includes claim, source IO, conversion, publication,
// validation, and cleanup while remaining below the 180-second route ceiling.
export const DOCUMENT_PROCESSING_OPERATION_TIMEOUT_MS = 165_000;
// Keep cleanup/final-state persistence out of the engine's conversion budget.
export const DOCUMENT_PROCESSING_CLEANUP_RESERVE_MS = 10_000;
// Overall deadline for one in-process engine call when no larger operation owns
// an absolute deadline.
export const DOCUMENT_CONVERSION_TIMEOUT_MS = 150_000;
// Redaction is one page-count + transform operation, including its source read.
export const REDACTION_OPERATION_TIMEOUT_MS = 90_000;
// Single and merged public PDF downloads stay inside their route ceilings.
export const PUBLIC_DOWNLOAD_OPERATION_TIMEOUT_MS = 165_000;
export const MERGED_DOWNLOAD_OPERATION_TIMEOUT_MS = 270_000;
export const MERGED_DOWNLOAD_FINALIZE_RESERVE_MS = 20_000;
// ZIP preflight, transforms, staging, and archive construction share this cap.
export const ZIP_DOWNLOAD_OPERATION_TIMEOUT_MS = 270_000;
export const ZIP_DOWNLOAD_FINALIZE_RESERVE_MS = 20_000;
// Developer diagnostics bound explicit engine smoke checks; startup stays lazy.
export const ENGINE_BOOT_PROBE_TIMEOUT_MS = 10_000;

// --- Background room ZIP --------------------------------------------------
// A room within DATA_ROOM_ZIP_MAX_DOCUMENTS files and
// DATA_ROOM_ZIP_MAX_INPUT_BYTES keeps the direct download. A larger room is
// built as one background ZIP job, up to these ceilings (owner decision,
// Sprint 3). Above either ceiling the request is refused with a clear message.
export const BACKGROUND_ZIP_MAX_FILES = 20_000;
export const BACKGROUND_ZIP_MAX_BYTES = 10 * 1024 ** 3; // 10 GiB
// The archive writer uploads the ZIP in parts of this size (S3 multipart parts
// must be at least 5 MiB, except the last).
export const BACKGROUND_ZIP_UPLOAD_PART_BYTES = 16 * 1024 * 1024; // 16 MiB
// A finished archive is deleted this long after it is ready.
export const BACKGROUND_ZIP_RETENTION_MS = 24 * 60 * 60 * 1000; // 24 h

// --- Background jobs ------------------------------------------------------
// Attempts before a job goes to the dead list.
export const BACKGROUND_JOB_DEFAULT_MAX_ATTEMPTS = 5;
// One step's working time; the step saves progress and returns before this.
export const BACKGROUND_JOB_STEP_TIME_BUDGET_MS = 20_000;
// A claim's lease. Longer than one step, so a live worker never loses it; a
// stale worker's lease token no longer matches and its writes are refused.
export const BACKGROUND_JOB_LEASE_MS = 60_000;
// Retry delay: base * 2^(attempt - 1), capped.
export const BACKGROUND_JOB_RETRY_BASE_MS = 30_000;
export const BACKGROUND_JOB_RETRY_MAX_MS = 30 * 60 * 1000; // 30 min

// --- Room builder ---------------------------------------------------------
// Limits for a room created together with its folder tree.
export const ROOM_TREE_MAX_FOLDERS = 1_000;
export const ROOM_TREE_MAX_DEPTH = 10;

// --- Audit log ------------------------------------------------------------
export const AUDIT_LOG_PAGE_SIZE = 50;

// Role options for user profiles
export const ROLE_OPTIONS = [
  "Founder / Executive",
  "Sales",
  "Marketing",
  "Customer Success",
  "Product",
  "Engineering / IT",
  "Data / Analytics",
  "Finance",
  "Legal",
  "Operations",
  "Procurement / Vendor Mgmt",
  "Security / Compliance",
  "Design / Creative",
  "Other",
] as const;

export const INDUSTRY_OPTIONS = [
  "Software / SaaS",
  "Finance / Fintech",
  "Legal",
  "Healthcare / Life Sciences",
  "Education",
  "Manufacturing / Industrial",
  "Real Estate / Construction",
  "Consulting / Agency",
  "Media / Entertainment",
  "Government / Public Sector",
  "Nonprofit",
  "Energy / Utilities",
  "Retail / Ecommerce",
  "Other",
] as const;
