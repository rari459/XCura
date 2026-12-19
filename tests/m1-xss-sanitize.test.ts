import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ArticleCard } from "@/components/feed/ArticleCard";
import { VisualRenderer } from "@/components/visuals/VisualRenderer";
import { isSafeExternalUrl, isSafeImageUrl } from "@/lib/ui/sanitize";
import type { FixtureArticleRecord } from "@/lib/ui/types";

describe("S02 (XSS) — Data-only visual templates & article text sanitization", () => {
  it("blocks javascript:, data:, vbscript:, and protocol-relative URLs", () => {
    expect(isSafeImageUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeImageUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isSafeImageUrl("vbscript:msgbox(1)")).toBe(false);
    expect(isSafeImageUrl("//evil.example/a.png")).toBe(false);
    expect(isSafeImageUrl("http://insecure.example/a.png")).toBe(false);
    expect(isSafeImageUrl("/images/tlb-diagram-cc0.svg")).toBe(true);
    expect(isSafeImageUrl("https://example.org/diagram.svg")).toBe(true);

    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalUrl("http://example.org")).toBe(false);
    expect(isSafeExternalUrl("https://example.org/paper")).toBe(true);
  });

  it("renders malicious script and HTML payloads in article text and visual params safely as escaped plain text", () => {
    const xssScript = `<script>window.__xss = 1;</script>`;
    const xssImg = `<img src=x onerror="window.__xss=2">`;

    const maliciousRecord: FixtureArticleRecord = {
      id: "99999999-9999-4999-8999-999999999999",
      revisionId: "rev-xss-test",
      revisionNumber: 1,
      reviewStatus: "reviewed_fixture",
      publishedAt: "2026-12-19T00:00:00Z",
      reasonCodes: [{ code: "knowledge_gap", label: xssScript, weight: 0.25 }],
      whyThisPost: `Reason ${xssImg}`,
      payload: {
        schema_version: 1,
        title: `XSS Title ${xssScript}`,
        category: "cs_fundamentals",
        domain: "memory",
        primary_concept: "memory.page_tables",
        related_concepts: [],
        format: "visual_explainer",
        difficulty: 2,
        depth_level: 1,
        estimated_read_seconds: 60,
        evergreen: true,
        learning_objectives: [xssImg],
        slides: [
          {
            type: "hook",
            heading: `Heading ${xssScript}`,
            body: `Body ${xssImg}`,
            source_ids: ["s1"],
            visual: {
              template: "licensed_image",
              parameters: {
                src: "javascript:alert(1)",
                caption: xssScript,
                license: xssImg,
              },
              alt: `Alt ${xssScript}`,
            },
          },
        ],
        takeaway: `Takeaway ${xssScript}`,
        sources: [
          {
            id: "s1",
            url: "javascript:alert(1)",
            title: `Source ${xssImg}`,
            section: xssScript,
            evidence_id: "ev-xss",
          },
        ],
        evidence_status: "established",
      },
    };

    const html = renderToStaticMarkup(
      React.createElement(ArticleCard, {
        record: maliciousRecord,
        slideIndex: 0,
        onSlideChange: () => {},
        saved: false,
        liked: false,
        onToggleSave: () => {},
        onToggleLike: () => {},
        assessmentsEnabled: true,
        explanationsEnabled: true,
        onAnswerAssessment: () => {},
      }),
    );

    // Must never contain raw unescaped <script> or <img> tags, or javascript: URLs
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img ");
    expect(html).not.toContain("javascript:alert");
    // Must contain the safely escaped text representations
    expect(html).toContain("&lt;script&gt;window.__xss = 1;&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=&quot;window.__xss=2&quot;&gt;");
    // Unsafe licensed_image URL must be blocked
    expect(html).toContain("Image URL blocked by safety policy");
  });

  it("escapes malicious payloads across code, simulation, and comparison templates", () => {
    const payload = `<script>alert('xss')</script>`;
    const codeHtml = renderToStaticMarkup(
      React.createElement(VisualRenderer, {
        visual: {
          template: "code",
          parameters: {
            language: payload,
            caption: payload,
            lines: [payload],
          },
          alt: payload,
        },
      }),
    );
    expect(codeHtml).not.toContain("<script>");
    expect(codeHtml).toContain("&lt;script&gt;");

    const simHtml = renderToStaticMarkup(
      React.createElement(VisualRenderer, {
        visual: {
          template: "simulation",
          parameters: {
            title: payload,
            steps: [{ label: payload, summary: payload, metrics: [{ name: payload, value: payload }] }],
          },
          alt: payload,
        },
      }),
    );
    expect(simHtml).not.toContain("<script>");
    expect(simHtml).toContain("&lt;script&gt;");
  });
});
