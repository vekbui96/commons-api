/** Synthetic fixtures for this app's tests (the repo is public: nothing real). Not used by the app. */

/** A unit cube (12 triangles) as ASCII STL, as OpenSCAD writes it. */
export function cubeStl(size = 10): string {
  const v = (x: number, y: number, z: number) => [x * size, y * size, z * size].join(" ");
  const quads = [
    [
      [0, 0, 0],
      [1, 0, 0],
      [1, 1, 0],
      [0, 1, 0],
    ],
    [
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ],
    [
      [0, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
      [0, 0, 1],
    ],
    [
      [0, 1, 0],
      [1, 1, 0],
      [1, 1, 1],
      [0, 1, 1],
    ],
    [
      [0, 0, 0],
      [0, 1, 0],
      [0, 1, 1],
      [0, 0, 1],
    ],
    [
      [1, 0, 0],
      [1, 1, 0],
      [1, 1, 1],
      [1, 0, 1],
    ],
  ] as const;
  const facets: string[] = [];
  for (const [a, b, c, d] of quads)
    for (const tri of [
      [a, b, c],
      [a, c, d],
    ])
      facets.push(
        `facet normal 0 0 0\n outer loop\n${tri.map((p) => `  vertex ${v(p[0], p[1], p[2])}`).join("\n")}\n endloop\nendfacet`,
      );
  return `solid OpenSCAD_Model\n${facets.join("\n")}\nendsolid OpenSCAD_Model\n`;
}
