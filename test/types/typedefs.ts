import type { AnnotationLayerParameters } from "pdfjs-dist/types/src/display/annotation_layer";

// A JSDoc `@typedef {import(...)}` whose path doesn't resolve is emitted as
// `any`, without any error, so check that these parameter types are resolved.
type IsAny<T> = 0 extends 1 & T ? true : false;

const typedefsResolve: [
  IsAny<AnnotationLayerParameters["annotationEditorUIManager"]>,
  IsAny<AnnotationLayerParameters["optionalContentConfig"]>,
] = [false, false];

console.log(typedefsResolve);
