# `@dockosha/provider-interface`

`@dockosha/provider-interface` is the runtime-independent contract between
DocKosha and a document-processing provider. It defines the stable operation
and error inventories, result envelopes, and method signatures used for PDF
merge and watermarking, page inspection, CSV conversion, optional Markdown and
Office conversion, redaction, and provider probes.

This package is covered by the root
[AGPL-3.0-or-later license](../../LICENSE). Enterprise licensing is available only
through a separate signed agreement. A
provider declares its supported operations through `capabilities`, and callers
must handle the typed `unsupported_feature` failure for operations outside the
declared envelope.

DocYantra is the mandatory direct `0.0.29` implementation for the application.
It supports the documented PDF and Office operations and returns typed failures
outside its validated envelope; there is no provider-selection environment
variable or fallback provider.

Implementations must enforce their own safety, resource, and fidelity limits
and return typed failures rather than silently omitting document content.

## Optional page operations

Two capabilities are optional and absent from the released `0.0.29` engine:

- `page_text`: `pageText` returns each page's visible text with its page box,
  rotation and whether it has visible text, is image-only or needs
  recognition. Invisible, clipped, covered and off-page glyphs are left out
  and only counted. With `phrases`, it also returns where each phrase stands
  on its page.
- `page_images`: `pageImages` lists each page's embedded images (pixel size,
  placement, status `ok`, `unreadable` or `too_large`) without bytes;
  `pageImage` returns one image's bytes (JPEG passed through, other formats as
  PNG); `mapPageRegion` maps a region between displayed-page percent, PDF
  points and image pixels for rotations 0, 90, 180 and 270. `drawRefusal`
  says why a viewer cannot draw an image completely.

In both, a page that needs recognition carries one `reason`: `damaged`,
`too_complex`, `unsupported`, `visibility_unclear`, `scan`, `unknown_letters`
or `no_text`. `hasCommentText` says that a comment or form field on the page
has text, which is not returned.

The engine has no rasterizer: a page whose content is not an embedded image
(for example text drawn as outlines) reports that it needs recognition with
no image available. Callers must treat `unsupported_feature` from these
methods as "this engine does not offer the operation", not as an outage.
