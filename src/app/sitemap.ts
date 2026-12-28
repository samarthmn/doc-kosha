import type { MetadataRoute } from "next";
import { getAllBlogPosts } from "@/modules/blog/server/blogRepository";
import { getAllDemoWorkflows } from "@/modules/demos/catalog";
import { customerStories } from "@/content/customerStories";
import { docsSource } from "@/modules/docs/source";

const rawUrl = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
const appUrl = rawUrl.replace(/\/$/, "");

export default function sitemap(): MetadataRoute.Sitemap {
  const demoPages = [
    "/demos",
    ...getAllDemoWorkflows().map((workflow) => `/demos/${workflow.slug}`),
  ];
  const marketingPages = [
    "/",
    "/about",
    "/features",
    "/features/data-room",
    "/features/single-document",
    "/features/watermarking",
    "/features/nda",
    "/features/custom-url",
    "/features/redaction",
    ...demoPages,
    "/docyantra",
    "/free-virtual-data-room",
    "/secure-document-sharing",
    "/dockosha-facts",
    "/hosted-vs-self-hosted",
    "/self-hosting",
    "/security",
    "/security/subprocessors",
    "/security/questionnaire",
    "/security/dpa",
    "/pricing",
    "/pricing/features",
    "/faq",
    "/contact",
    ...customerStories.map((story) => story.href),
    "/data-request",
    "/privacy-policy",
    "/cookie-policy",
    "/terms-and-conditions",
    "/blog",
  ];

  const posts = getAllBlogPosts();

  const marketingEntries: MetadataRoute.Sitemap = marketingPages.map(
    (path) => ({
      url: `${appUrl}${path}`,
      changeFrequency: path === "/" ? "weekly" : "monthly",
      priority: path === "/" ? 1 : 0.6,
    }),
  );

  const blogEntries: MetadataRoute.Sitemap = posts.map((post) => ({
    url: `${appUrl}/blog/${post.slug}`,
    lastModified: post.updatedISO ?? post.dateISO,
    changeFrequency: "monthly",
    priority: 0.65,
  }));

  const docsEntries: MetadataRoute.Sitemap = docsSource
    .getPages()
    .map((page) => ({
      url: `${appUrl}${page.url}`,
      changeFrequency: "monthly",
      priority: 0.5,
    }));

  return [...marketingEntries, ...blogEntries, ...docsEntries];
}
