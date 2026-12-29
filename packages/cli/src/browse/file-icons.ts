// Decision, Link and Code are original symbols. Brand marks from Simple Icons 11.15.0 (CC0), https://github.com/simple-icons/simple-icons/tree/11.15.0/icons
// Each silhouette has a 20px indexed PNG for inline images and a 16px, two-bit
// mask for text terminals. The small Office tiles use a high-contrast initial.
import { type Span, span } from "../render/spans";
import { drawImage, imageProtocol, type ImageProtocol } from "../render/terminal-images";
import type { Theme } from "./theme";

type Logo = { tile?: boolean; colors: [number, number, number, number]; pixels: string; png: string };
const logos: Record<string, Logo> = {
  "Decision": {
    colors: [16, 234, 79, 79], pixels: "BqqqkD////y////+v//+/r//9L6/v9D+vh9C/r8FC/6/gC/+v+C//r////6////+L///+AP5VUAD0AAAAgAAAA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEVf169f169f169f168pFJi+AAAABHRSTlMAVar/oA4xLwAAAFxJREFUeJxtkVEWACEIAgHvf+d9bmZp8udYIgUALIKL1sSBOdULVaH0Qq1pBQr4y4DkbatoeZWrxEm/d9bbM0uMNLqjHXeeaJoTjdnHV4oUpi0gVyGaaOrIv6OBD+R7Aym4P4sFAAAAAElFTkSuQmCC",
  },
  "Link": {
    colors: [16, 234, 111, 111], pixels: "AAALoAAAf/gAAPguAAHQDgAFAA8Ab+AuAfr0fAfQJfQfWAfQPR+vQLgL+QDwAFAAsAdAALgvAAAv/QAACuAAAA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEWHr/+Hr/+Hr/+Hr/+OO5KNAAAABHRSTlMAVar/oA4xLwAAAGZJREFUeJxlkUsSwDAIQvVx/zt30pgULRsd/GBIhCERZDSgFzk4ks6mxIoVDkkNED8gfboq3dtZuuz0FEXmO4fu6p3A4MDLlZwF+M0mZRfYUWtu2OKdeLFexTRHgLoN2XQvC+qf8ABEpQGLlHqjzQAAAABJRU5ErkJggg==",
  },
  "Code": {
    colors: [16, 234, 79, 79], pixels: "AAAAAAAAdAAAALQAAACwAAOA4sALQeHgLgLQuLgCwC64A4AuLgeAuAtLQeADiwLAAA4AAAAeAAAAHQAAAAAAAA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEVf169f169f169f168pFJi+AAAABHRSTlMAVar/oA4xLwAAAFxJREFUeJyFkFEOwCAIQ6G9/50XoQTdyORD5aUUxOwS8C9zYhDO8Cgn83S9MkNYcqlZjN1HCZheaelRVsx0B0UnZm+pRk9W3pqS3R5liX3Qsmz28/H7NrTMQXjGA+LJARR6mcJdAAAAAElFTkSuQmCC",
  },
  "Excel workbook": {
    tile: true, colors: [16, 29, 42, 255], pixels: "AAAAAACqqqoAgCgCAIAoAlVVqqp1XSgCXXUoAlfVqqpX1aqqXXUoAnVdKAJVVaqqAIAoAgCAKAIAqqqqAAAAAA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEUA14cA14cA14cA14egwxs/AAAABHRSTlMAVar/oA4xLwAAAFtJREFUeJyNkFEKwCAMQ5OX+9952PqxDoUFNPCgNka6iqmGwTYEg8mGbqvbF5iDXtCOSwsiIidzXHbZgEgsIx3zDuvxz7jF2jUh9BmRDuH//31X11lGdceSP3oAz2sCNev31PYAAAAASUVORK5CYII=",
  },
  "Word document": {
    tile: true, colors: [16, 25, 75, 255], pixels: "AAAAAACqqqoAgAACAIAAAlVVqqp1XQACdV0AAnVdqqp33aqqf/0AAl11AAJVVaqqAIAAAgCAAAIAqqqqAAAAAA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEVfr/9fr/9fr/9fr/8Go8h0AAAABHRSTlMAVar/oA4xLwAAAF1JREFUeJyNkAkKwCAQAyfJ//9cPFp0UWhQkYFoNnCVdw0YS7LlfmRCLTZdYA4iHhdHr0KkuVa7CLhAYxDOF7N9BBKkwjZDNnt7NKhAe+w10in8/9lndV17dceSix6XwgHz1OJ+CwAAAABJRU5ErkJggg==",
  },
  "PowerPoint presentation": {
    tile: true, colors: [16, 166, 209, 255], pixels: "AAAAAAAKqgAAaaaQAZBgZFVVYBh/1WAKdXVgBnV1aqp/1VVadVUABnVVAApVVQAYAZAAZABpBpAACqoAAAAAAA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEX/h1//h1//h1//h1+V+wxCAAAABHRSTlMAVar/oA4xLwAAAGxJREFUeJx90EEOwCAIRFHmz/3v3NBpFZOmrPSJIlT9hQB0kg3GZhu9kTvfWqYK9rqqvCJY0NgVBsoq55GNndpoio3yjShIws919XUOTPXdyAfehfKhhVpZA2G2+a6PgWSA41zpljm67yGfcQF6zgHDJCI6twAAAABJRU5ErkJggg==",
  },
  "PDF": {
    colors: [16, 52, 131, 203], pixels: "AAYAAAAFgAAABYAAAAaAAAAGQAAAB0AAAAcAAAAKgAAAHFAAACglVAA5VQcBoAGqGsAAAFNAAACKAAAAZAAAAA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEX/X1//X1//X1//X18F+xOaAAAABHRSTlMAVar/oA4xLwAAAFVJREFUeJxtkIEKgFAIA73t//857BlFThDhGLpZNSXVKmBTCidlgmmpHCEJblYOShx8yrVp34bT39tIpuM+3NatazA+eE22XDP/dsT+ZbMVRil1etkFez4Aqp5EMGcAAAAASUVORK5CYII=",
  },
  "OneNote": {
    tile: true, colors: [16, 97, 141, 255], pixels: "AAAAAACqqqoAgAACAIAAAlVVAAJ1XQCqfV0AgnddAIJ13QCqdX0AgnVdAIJVVQCqAIAAggCAAIIAqqqqAAAAAA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEWvh/+vh/+vh/+vh//OrlItAAAABHRSTlMAVar/oA4xLwAAAGNJREFUeJx9kFEOwCAIQ3nl/ndeEKa4zTXBjxdqAbOjtCuhC5DQeLwgzcYB+tQGpawZGRCTQ0EfQQGtQdKOmd4Qxe8FR2RAbxCq02VP+zbS3bkN39ZYa6b9B+YdEb5O93nkhy5+SgHdQGalRQAAAABJRU5ErkJggg==",
  },
  "Google Sheets": {
    colors: [16, 23, 29, 42], pixels: "C//kAAv/7QAL/+9AC//v0Av/6qAL///gC1VV4AtteeALVVXgC2lp4AtZZeALqqrgC///4Av//+AL///gC///4A==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEUA14cA14cA14cA14egwxs/AAAABHRSTlMAVar/oA4xLwAAAFFJREFUeJyl0UkKwDAMQ1Hp+/53LoU4dqlpFhV488ggEkkiVqwdpwVMGEy49YGp/Ux4YavgXAN0dLu0sE9h5ozTdtm6pyNUJ3+X/4H1HbGe7gIj4wKyoSe2ywAAAABJRU5ErkJggg==",
  },
  "Google Docs": {
    colors: [16, 23, 67, 75], pixels: "C//UAAv/7QAL/+9AC//v0Av/6pAL///gC5VW4Av//+ALlVbgC+qr4Avqr+AL6q/gC///4Av//+AL///gC///4A==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEVfr/9fr/9fr/9fr/8Go8h0AAAABHRSTlMAVar/oA4xLwAAAEtJREFUeJyl0dEKwCAMQ9Ek/f9/3kZtRyW4h93HA0FRAFBkIjpGoeQw5LB1YOmLfNowY6NWA+vQgXbO1Tce5vZKG9r5D+zvyKe65QI5OgLbVvjS/gAAAABJRU5ErkJggg==",
  },
  "Google Slides": {
    colors: [16, 58, 136, 220], pixels: "C//UAAv/3QAL/99AC//v0Av/6pAL///gC1VV4Atv+eALb/ngC2/54AtFUeAL///gC///4Av//+AL///gC///4A==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEX/1wD/1wD/1wD/1wDP86c1AAAABHRSTlMAVar/oA4xLwAAAExJREFUeJyt0TEOwCAMQ1Hbuf+doQqYUGWq+sc3kAAAoMhEOMZGqcNQh9YLtx7k0wszGrWqyDL04DqCXzHnXOjbqa7U7vk3+jvyqaYMLRMCySiXC6AAAAAASUVORK5CYII=",
  },
  "Google Drive": {
    colors: [16, 23, 65, 78], pixels: "AAAAAAAf+AAAS/0AAOP/AAL2/4AD+P/AC/1/4B/4L/Qv9B/4f+AKqf/FVVV/n//9Py///B1///QI///gAAAAAA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEVf14df14df14df14fZ/4NKAAAABHRSTlMAVar/oA4xLwAAAF1JREFUeJx9j0ESwDAIAhX//+eOsRI4tJwSBxaN+BGO0odZLdgIgTNVa9VrLQF2EA7ICZYBMBazkqZW9spa8rxrSYggxx8xkhBNZPchqr9LIyrvNXI+PLydYS0fegC2cwJXt1GnYwAAAABJRU5ErkJggg==",
  },
  "GitHub": {
    colors: [16, 239, 247, 255], pixels: "ABqkAAH//0AL///gH7/+9D4EELy+AAC+vQAAfvwAAD/8AAA//QAAf74AAL560Af9LfAP+A4AD/AC8A+AAGAJAA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEXu7u7u7u7u7u7u7u5WLTuTAAAABHRSTlMAVar/oA4xLwAAAGtJREFUeJyNkEkOwCAMA+Px//9cNUsBtYdGYhsgdhJRIQDFHriDB8lb6IM1lc1wRNFa1IPMqyN9SqrnQ5R+fzwl/Ib+B29n30LyTudkZ03VqqwrL+8qWc1SbRVaHWRcIA18rLC+b/Y0QpXmAsFIAgKzgBceAAAAAElFTkSuQmCC",
  },
  "YouTube video": {
    colors: [16, 52, 131, 203], pixels: "AAAAAAAAAAAWqqqUf////b////7/8/////D////wD///8A////D////z//+////+f////RaqqpQAAAAAAAAAAA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEX/X1//X1//X1//X18F+xOaAAAABHRSTlMAVar/oA4xLwAAAD1JREFUeJylkEkKADAMAtX8/8+9BUuEFjLHAc0CLKFUhkSANSA0pbLsjNmW3m4SXfWSIX4N+t8znhkfsuMAaPMC7+F9mtoAAAAASUVORK5CYII=",
  },
  "arXiv paper": {
    colors: [16, 88, 167, 203], pixels: "CgAAAAqAA8ACoA/AAKgvAACpvAAAJvgAAAjgAAAPIAAAD+AAAAvwAAAq+AAAar4AAKgvAAKgC8ACgALwAAAAsA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEX/X1//X1//X1//X18F+xOaAAAABHRSTlMAVar/oA4xLwAAAFFJREFUeJxt0EEOwCAQQlEY7n/nVmOd2K/LFxSiJFs8VmsHWp0wmxgvHLa0UuijzSCGlYS9zkU9mhGtsHsqro9JgWH86jh09/50txmGj/r0xQd2lwCX5h3rYQAAAABJRU5ErkJggg==",
  },
  "npm package": {
    colors: [16, 52, 131, 203], pixels: "v////v///////////qqqv/0AAH/9AAB//QD0f/0A9H/9APR//QD0f/0A9H/9APR//lX1f///////////v////g==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEX/X1//X1//X1//X18F+xOaAAAABHRSTlMAVar/oA4xLwAAADBJREFUeJxjYGLGAEwMmGLMzCQKMjHCARNckJEBDhiJEWRiYsIUBPEGtyAFQYctOgDMXgNv+XaM0gAAAABJRU5ErkJggg==",
  },
  "PyPI package": {
    colors: [16, 23, 67, 75], pixels: "AAAAAAAAG5AAAv/gAAP//QAD6/8AG///AH///wB///8Af///AH//5QB//+AAb6+QAAQ/0AAAKQAAAAAAAAAAAA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEVfr/9fr/9fr/9fr/8Go8h0AAAABHRSTlMAVar/oA4xLwAAAFNJREFUeJyNkEEOACEIA2n7/z9vFhVRTLQHD0MltGZXgShEknhAUvZCISxwDAL6bzFDThIwLTxAPjvdjQqRj+w7Z0zPyPYs2cexW01/G3t1VslVH6AcAd1qLapZAAAAAElFTkSuQmCC",
  },
  "X post": {
    colors: [16, 239, 247, 255], pixels: "VUAAFH/gAPQtdAPgDy0LgAePLgAB1/wAALXwAAAstAAAHjwAAC9eAAC+10AB8LLQB9A4sB9AHng9AAf9FAABVQ==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEXu7u7u7u7u7u7u7u5WLTuTAAAABHRSTlMAVar/oA4xLwAAAGNJREFUeJxtUAEOADEEo/7/54sSUzmJoJtSZn+GSMMqvUJnDzPL2LlPj0fQN5Y9MKc/LFHPl+D3saKdcUIrmDUlFOQwXDTWtiK2t92KL20pVlq0EizaUeckCb0MU1ZyhXNxsQ8/CAGF2o5AMAAAAABJRU5ErkJggg==",
  },
  "Stack Overflow question": {
    colors: [16, 58, 137, 215], pixels: "AAAYAAAAHgAAAUdAAALSwAAAuOAAFC50AC9HkAAG+YAAUC8AAL+VACQGvWAoVVRwKP/9cCgAAHApVVWwL///8A==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEX/r1//r1//r1//r18v29FcAAAABHRSTlMAVar/oA4xLwAAAGFJREFUeJyFkNEOwCAIA7n2//95w4hDt2T3eKkFjGiIeGN/WOzDSBGyDulhOa3Za5m21+JcBxs9rcj5kHOpoenTKb2nNEq3oDJlr+OZ3eSwXKMkRZcufpP996a0Gktu3PIC5oQBd+V6b40AAAAASUVORK5CYII=",
  },
  "Markdown": {
    colors: [16, 237, 243, 249], pixels: "AAAAAAAAAAAAAAAAv////v/////5+b2/9HC8f/QAvH/0iLAf9Oy4f/n9vv//////v////gAAAAAAAAAAAAAAAA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEWysrKysrKysrKysrLaS1AcAAAABHRSTlMAVar/oA4xLwAAAFNJREFUeJylkEEOACEIA9vy/z9vLBp2F242xsOEklHgNvwFgKJF6CxiQXk6Lx3oHQBXkQUhDtAWX0j5xLLxKsNgDjEVNzzNqr+UyrPLj88cP+QuD+afAlObbmecAAAAAElFTkSuQmCC",
  },
  "HTML": {
    colors: [16, 58, 131, 209], pixels: "P////D////wv///4LgAAuC4FVbguH//4Hxqq9B8AAPQfqqD0D1/x8A9L4fAPQAHwD+lr8Av//+AG//+QABvkAA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEX/h1//h1//h1//h1+V+wxCAAAABHRSTlMAVar/oA4xLwAAAF5JREFUeJyV0FsOgCAMRNG50/3v2dRiBWI09gc4PDJFcmxl6QeSY1dEUJh7o/yJ05uJuV5QjVe9ojsSiW7EFZsJqb7YUJy3GxnRlnk1X4djxr2hZxT0nxruRsSZdiwOSsACkJBVQ34AAAAASUVORK5CYII=",
  },
  "Notion": {
    colors: [16, 239, 247, 255], pixels: "Far/QLVUAKC4ABV9v//+qr5AAAa+BQaGvh+CRr4P0ka+DvJGvg26Rr4NP0a+DR9Gfg4LRi4VAQYKVWquA/6qVA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEXu7u7u7u7u7u7u7u5WLTuTAAAABHRSTlMAVar/oA4xLwAAAHNJREFUeJxlkFkOxDAIQ73c/84jY5VMG/+AHsgJBsBIkmyLiJhW0oxAK1AtK2VZDuV6yGbgUalQe74MBh6U6UKOVV89mykAzC/UDcfgCxGDC9LWBbd9QSzkAzmJFUL9/CQ55wZ26e/QZtlwtHnxCb+Dxo8f31gCSlVgciMAAAAASUVORK5CYII=",
  },
  "Figma": {
    colors: [16, 59, 137, 216], pixels: "Ab/+QANBQcAKAUCgCgFAoANBQcAC//+AA0HRwAoBgKAKAYCgA0HRwAL/rkADQUAACgFAAAoCQAADRwAAAbkAAA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEX/r4f/r4f/r4f/r4eQ2ZhTAAAABHRSTlMAVar/oA4xLwAAAGBJREFUeJyVkUsOwCAIROdz/zs3AmJjjUlZkPCEGVEAAOUKERW0SCqSJ5X2DCBPs6RvkEEDsjUhS3KkKQl4OBftxvRdIv/cj+NHo7qSxvrNuA1+jO4wy7X1euStMb/jzR4iHAE5dCOHugAAAABJRU5ErkJggg==",
  },
  "GitLab": {
    colors: [16, 58, 131, 209], pixels: "BQAAUA4AALAfAAD0L0AB+D+AAvx/6qv9v////v//////////v////j////wL///gAf//QAB//QAAC+AAAAFAAA==",
    png: "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAMAAAC6V+0/AAAADFBMVEX/h1//h1//h1//h1+V+wxCAAAABHRSTlMAVar/oA4xLwAAAF5JREFUeJxtkVEOACAIQkHuf+dWZmrFj+4NdBYAkDiKnrKEJu6qhNoOSSdPuWNWy7Q7ZlWm3aHVcGkZ5OlL9HSX4WXSH37j30UvZZx0szgq5qG+Q7NV2piPMDwqnzIAHe8CpzQD55MAAAAASUVORK5CYII=",
  },
};

function logoFor(label: string) {
  if (label === "GitHub code" || label === "Gist" || label === "Repository") return logos.Code;
  if (label === "Docs" || label === "Post" || label === "Hacker News post") return logos.Link;
  return logos[label.startsWith("GitHub ") ? "GitHub" : label];
}

const protocol = imageProtocol();
const images = new Map<string, string>();

/** Reserve the same three columns for images and plain text. */
export function fileMark(symbol: string, label: string, theme: Theme, graphics: ImageProtocol | null = protocol): Span {
  const logo = logoFor(label);
  const text = (logo?.tile ? symbol + "▌" : symbol).padEnd(3);
  if (!logo || !theme.base) return span(text, theme.accent);
  const ink = theme.fg(logo.tile ? logo.colors[2] : logo.colors[3]);
  if (!graphics) {
    if (logo.tile) {
      return span(text, value => value === text ? `\x1b[48;5;${logo.colors[1]}m\x1b[38;5;255m${symbol}${theme.base}${ink("▌")} ` : ink(value));
    }
    return span(text, ink);
  }
  const key = graphics + label;
  let image = images.get(key);
  if (!image) {
    image = drawImage(graphics, { bytes: Buffer.from(logo.png, "base64"), type: "image/png" }, { cols: 2, rows: 1 }) ?? "";
    images.set(key, image);
  }
  // iTerm advances the cursor and Kitty keeps it still. Restore before advancing once.
  return span(text, shown => image && shown === text ? `\x1b7${image}\x1b8\x1b[3C` : ink(shown));
}

const art = new Map<string, Span[][]>();

/** A half-block paints two vertical pixels in a single text cell. */
export function logoRows(label: string, theme: Theme): Span[][] {
  const logo = logoFor(label);
  if (!logo) return [];
  const key = (theme.base ? "color:" : "plain:") + label;
  const cached = art.get(key);
  if (cached) return cached;
  const bytes = Buffer.from(logo.pixels, "base64");
  const pixel = (i: number) => (bytes[i >> 2]! >> (6 - 2 * (i % 4))) & 3;
  const rows = Array.from({ length: 8 }, (_, y) => {
    const row: Span[] = [];
    for (let x = 0; x < 16; x++) {
      const i = y * 32 + x;
      const top = pixel(i);
      const bottom = pixel(i + 16);
      const glyph = top === bottom ? top >= 2 ? "█" : " " : top > bottom ? "▀" : "▄";
      if (!theme.base || (!top && !bottom)) row.push(span(glyph));
      else {
        const bg = glyph === "▄" ? top : bottom;
        const fg = glyph === "▄" ? bottom : top;
        row.push(span(glyph, text => `\x1b[48;5;${logo.colors[bg]}m\x1b[38;5;${logo.colors[fg]}m${text}${theme.base}`));
      }
    }
    return row;
  });
  art.set(key, rows);
  return rows;
}
