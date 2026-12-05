/*
 * Vault Chat — chat with an Obsidian vault using local models.
 * Source lives in src/; `npm run build` bundles it into main.js.
 */
import { VaultChatPlugin } from './plugin.js';
import { canvasToText, canvasGroupMembers, placeCanvasNode, canvasColor, revertCanvasChange, shortCanvasIds, findCanvasNode, markdownHeight, textCardSize, imageDimensions, canvasMembership, fitCanvasGroups } from './canvas.js';
import { parseResearchPlan } from './constants.js';
import { SourceRegister, citedNumbers, wordsOf, likelyUsed, looksLikeEditRequest, claimsChange, parseTextToolCalls, estimateTokens, isImageExt, validateBase, splitThinking } from './helpers.js';
import { mergeAdjacentHits, extractPdfText, pdfHasText, embedTextFor, propertiesChunk, fileKind, bytesToB64, f32ToB64, b64ToF32, normalizeVec, dot, embedPrefixes, stripFrontmatter, chunkMarkdown } from './indexing.js';
import { OllamaInstaller, OllamaSetupModal, canOfferOllamaSetup } from './installer.js';
import { isLocalUrl } from './providers.js';
import { ToolArgError, normalizeToolArgs, toolSignature, toolReference, lineDiff, insertUnderHeading } from './tool-args.js';
import { READ_TOOLS, WRITE_TOOLS, WEB_TOOLS } from './tool-defs.js';
import { VaultTools } from './vault-tools.js';
import { decodeEntities, htmlToText, pageImages, imageTypeOf, rankSearxInstances, parseSearxHtml, parseDuckDuckGo } from './web.js';

export default VaultChatPlugin;

/** Exposed for tests and debugging. */
export const _internals = {
  OllamaSetupModal, OllamaInstaller, canOfferOllamaSetup, parseResearchPlan, rankSearxInstances, parseSearxHtml, pageImages, imageTypeOf, propertiesChunk, embedTextFor, WEB_TOOLS, htmlToText, parseDuckDuckGo, isLocalUrl, decodeEntities, SourceRegister, citedNumbers, likelyUsed, wordsOf, textCardSize, markdownHeight, imageDimensions, fitCanvasGroups, canvasMembership, normalizeToolArgs, ToolArgError, mergeAdjacentHits, toolSignature, toolReference, shortCanvasIds, findCanvasNode, READ_TOOLS, WRITE_TOOLS, revertCanvasChange, validateBase, canvasColor, placeCanvasNode, canvasGroupMembers, parseTextToolCalls, claimsChange, looksLikeEditRequest, estimateTokens, canvasToText, extractPdfText, pdfHasText, fileKind, bytesToB64, isImageExt, VaultTools, lineDiff, insertUnderHeading, chunkMarkdown, stripFrontmatter, normalizeVec, dot, f32ToB64, b64ToF32, embedPrefixes, splitThinking,
};
