import { expect, test } from "@playwright/test";

test("installs an app shell that is available offline without caching API data", async ({
  page,
  context,
}) => {
  // Seed the previous shell before the production worker can claim this origin.
  await page.route("**/previous-shell", (route) => route.fulfill({ body: "Previous shell" }));
  await page.goto("/previous-shell");
  await page.evaluate(async () => {
    const previous = await caches.open("rac-app-shell-previous");
    await previous.put("/icons/fieldwork-192.png", new Response("Previous icon"));
  });
  await page.goto("/");

  const manifest = await page.evaluate(async () => {
    const response = await fetch("/manifest.webmanifest");
    return (await response.json()) as {
      id?: string;
      scope?: string;
      start_url?: string;
      display?: string;
      icons?: Array<{ src: string; sizes: string; type: string; purpose: string }>;
    };
  });

  expect(manifest).toMatchObject({ id: "/", scope: "/", start_url: "/", display: "standalone" });
  expect(manifest.icons).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        src: "/icons/fieldwork-aurora-192.png",
        sizes: "192x192",
        type: "image/png",
      }),
      expect.objectContaining({
        src: "/icons/fieldwork-aurora-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      }),
      expect.objectContaining({
        src: "/icons/fieldwork-aurora-maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      }),
    ]),
  );

  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.ready.then(() => true)))
    .toBe(true);
  await page.reload();
  await expect(page).toHaveTitle(/Fieldwork/);

  const cachedPaths = await page.evaluate(async () => {
    const names = await caches.keys();
    const requests = await Promise.all(names.map(async (name) => (await caches.open(name)).keys()));
    return requests.flat().map((request) => new URL(request.url).pathname);
  });
  expect(cachedPaths).toContain("/");
  expect(cachedPaths).not.toContain("/icons/fieldwork-192.png");
  expect(cachedPaths).toEqual(expect.arrayContaining(manifest.icons?.map(({ src }) => src) ?? []));
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute(
    "href",
    "/icons/fieldwork-aurora.svg",
  );
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute(
    "href",
    "/icons/fieldwork-aurora-192.png",
  );
  expect(cachedPaths.some((path) => path.startsWith("/assets/") && path.endsWith(".js"))).toBe(
    true,
  );
  expect(cachedPaths.some((path) => path.startsWith("/api/"))).toBe(false);

  expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  const protocol = await context.newCDPSession(page);
  expect((await protocol.send("Page.getInstallabilityErrors")).installabilityErrors).toEqual([]);
  await protocol.detach();
  await context.setOffline(true);
  await page.goto("/");
  await expect(page).toHaveTitle(/Fieldwork/);
  await expect(page.getByRole("heading", { name: /your sessions/i })).toBeVisible();
  const images = await page.evaluate(
    async (icons) =>
      Promise.all(
        icons.map(async ({ src }) => {
          const image = new Image();
          image.src = src;
          await image.decode();
          return { width: image.naturalWidth, height: image.naturalHeight };
        }),
      ),
    manifest.icons?.filter(({ type }) => type === "image/png") ?? [],
  );
  expect(images).toEqual([
    { width: 192, height: 192 },
    { width: 512, height: 512 },
    { width: 512, height: 512 },
  ]);
  await page.goto("/sessions/unresolved");
  const unresolved = page.locator(".adaptive-workspace");
  await expect(unresolved).toBeVisible();
  await expect(unresolved).not.toHaveAttribute("data-harness", /.+/);
  await expect(unresolved).not.toHaveCSS("--background", "#07132c");
  await expect(unresolved).not.toHaveCSS("--background", "#f4f8ff");
});
