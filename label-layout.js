import { polygonArea } from './geometry.js';

let context;

export function createLabelLayout(svg, view) {
  const { width: viewportWidth, height: viewportHeight } = svg.getBoundingClientRect();
  const scale = view.w / viewportWidth;
  const boxes = [];
  context ||= document.createElement('canvas').getContext('2d');
  const fontFamily = getComputedStyle(svg).fontFamily;

  return {
    width(text, size, weight, family = fontFamily) {
      context.font = `${weight} ${size}px ${family}`;
      return context.measureText(text).width;
    },
    place(x, y, width, height) {
      const left = (x - view.x) / scale - width / 2;
      const top = (y - view.y) / scale - height / 2;
      const box = { left, top, right: left + width, bottom: top + height };
      if (box.left < 0 || box.top < 0 || box.right > viewportWidth || box.bottom > viewportHeight) return false;
      if (boxes.some(other => box.left < other.right + 4 && box.right + 4 > other.left &&
          box.top < other.bottom + 4 && box.bottom + 4 > other.top)) return false;
      boxes.push(box);
      return true;
    },
  };
}

export function labelFitsZone(points, pixelsPerUnit) {
  return polygonArea(points) * pixelsPerUnit * pixelsPerUnit >= 28 * 28;
}
