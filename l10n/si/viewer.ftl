# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.


## Main toolbar buttons (tooltips and alt text for images)

pdfjs-previous-button =
    .title = කලින් පිටුව
pdfjs-previous-button-label = කලින්
pdfjs-next-button =
    .title = ඊළඟ පිටුව
pdfjs-next-button-label = ඊළඟ
# .title: Tooltip for the pageNumber input.
pdfjs-page-input =
    .title = පිටුව
# Variables:
#   $pageNumber (Number) - the currently visible page
#   $pagesCount (Number) - the total number of pages in the document
pdfjs-page-of-pages = ({ $pageNumber } / { $pagesCount })
pdfjs-zoom-out-button =
    .title = කුඩාලනය
pdfjs-zoom-out-button-label = කුඩාලනය
pdfjs-zoom-in-button =
    .title = විශාලනය
pdfjs-zoom-in-button-label = විශාලනය
pdfjs-zoom-select =
    .title = විශාල කරන්න
pdfjs-presentation-mode-button =
    .title = සමර්පණ ප්‍රකාරය වෙත මාරුවන්න
pdfjs-presentation-mode-button-label = සමර්පණ ප්‍රකාරය
pdfjs-open-file-button =
    .title = ගොනුව අරින්න
pdfjs-open-file-button-label = අරින්න
pdfjs-print-button =
    .title = මුද්‍රණය
pdfjs-print-button-label = මුද්‍රණය
pdfjs-save-button =
    .title = සුරකින්න
pdfjs-save-button-label = සුරකින්න
# Used in Firefox for Android as a tooltip for the download button (“download” is a verb).
pdfjs-download-button =
    .title = බාගන්න
# Used in Firefox for Android as a label for the download button (“download” is a verb).
# Length of the translation matters since we are in a mobile context, with limited screen estate.
pdfjs-download-button-label = බාගන්න
pdfjs-bookmark-button-label = පවතින පිටුව

##  Secondary toolbar and context menu

pdfjs-tools-button =
    .title = මෙවලම්
pdfjs-tools-button-label = මෙවලම්
pdfjs-first-page-button =
    .title = මුල් පිටුවට යන්න
pdfjs-first-page-button-label = මුල් පිටුවට යන්න
pdfjs-last-page-button =
    .title = අවසන් පිටුවට යන්න
pdfjs-last-page-button-label = අවසන් පිටුවට යන්න
pdfjs-cursor-text-select-tool-button =
    .title = පෙළ තේරීමේ මෙවලම සබල කරන්න
pdfjs-cursor-text-select-tool-button-label = පෙළ තේරීමේ මෙවලම
pdfjs-cursor-hand-tool-button =
    .title = අත් මෙවලම සබල කරන්න
pdfjs-cursor-hand-tool-button-label = අත් මෙවලම
pdfjs-scroll-page-button =
    .title = පිටුව අනුචලනය භාවිතය
pdfjs-scroll-page-button-label = පිටුව අනුචලනය
pdfjs-scroll-vertical-button =
    .title = සිරස් අනුචලනය භාවිතය
pdfjs-scroll-vertical-button-label = සිරස් අනුචලනය
pdfjs-scroll-horizontal-button =
    .title = තිරස් අනුචලනය භාවිතය
pdfjs-scroll-horizontal-button-label = තිරස් අනුචලනය

## Document properties dialog

pdfjs-document-properties-button =
    .title = ලේඛනයේ ගුණාංග…
pdfjs-document-properties-button-label = ලේඛනයේ ගුණාංග…
pdfjs-document-properties-file-name = ගොනුවේ නම:
pdfjs-document-properties-file-size = ගොනුවේ ප්‍රමාණය:
pdfjs-document-properties-title = සිරැසිය:
pdfjs-document-properties-author = කර්තෘ:
pdfjs-document-properties-subject = මාතෘකාව:
pdfjs-document-properties-keywords = මූල පද:
pdfjs-document-properties-creation-date = සෑදූ දිනය:
pdfjs-document-properties-modification-date = සංශෝධිත දිනය:
pdfjs-document-properties-creator = නිර්මාතෘ:
pdfjs-document-properties-producer = පීඩීඑෆ් සම්පාදක:
pdfjs-document-properties-version = පීඩීඑෆ් අනුවාදය:
pdfjs-document-properties-page-count = පිටු ගණන:
pdfjs-document-properties-page-size = පිටුවේ තරම:
pdfjs-document-properties-page-size-unit-inches = අඟල්
pdfjs-document-properties-page-size-unit-millimeters = මි.මී.
pdfjs-document-properties-page-size-orientation-portrait = සිරස්
pdfjs-document-properties-page-size-orientation-landscape = තිරස්
pdfjs-document-properties-page-size-name-a-three = A3
pdfjs-document-properties-page-size-name-a-four = A4

## Variables:
##   $width (Number) - the width of the (current) page
##   $height (Number) - the height of the (current) page
##   $unit (String) - the unit of measurement of the (current) page
##   $name (String) - the name of the (current) page
##   $orientation (String) - the orientation of the (current) page

pdfjs-document-properties-page-size-dimension-string = { $width } × { $height } { $unit } ({ $orientation })
pdfjs-document-properties-page-size-dimension-name-string = { $width }×{ $height }{ $unit }{ $name }{ $orientation }

##

# The linearization status of the document; usually called "Fast Web View" in
# English locales of Adobe software.
pdfjs-document-properties-linearized = වේගවත් වියමන දැක්ම:
pdfjs-document-properties-linearized-yes = ඔව්
pdfjs-document-properties-linearized-no = නැහැ
pdfjs-document-properties-close-button = වසන්න
# Shown beneath an invalid signature card to explain why verification
# failed. The text comes from NSS (e.g. "Signature integrity has been
# compromised", "PKCS#7 signature could not be parsed") and is not
# itself localized — it is the underlying error message produced by
# the verification backend.
# Variables:
#   $reason (String) - error message describing why the signature
#                      could not be verified.
pdfjs-digital-signature-properties-reason = හේතුව: { $reason }

## Print

pdfjs-print-progress-message = මුද්‍රණය සඳහා ලේඛනය සූදානම් වෙමින්…
# Variables:
#   $progress (Number) - percent value
pdfjs-print-progress-percent = { $progress }%
pdfjs-print-progress-close-button = අවලංගු කරන්න
pdfjs-printing-not-supported = අවවාදයයි: මෙම අතිරික්සුව මුද්‍රණය සඳහා හොඳින් සහාය නොදක්වයි.
pdfjs-printing-not-ready = අවවාදයයි: මුද්‍රණයට පීඩීඑෆ් ගොනුව සම්පූර්ණයෙන් පූරණය වී නැත.

## Tooltips and alt text for side panel toolbar buttons

pdfjs-findbar-button =
    .title = ලේඛනයෙහි සොයන්න
pdfjs-findbar-button-label = සොයන්න
pdfjs-additional-layers = අතිරේක ස්තර

## Thumbnails panel item (tooltip and alt text for images)

# Variables:
#   $page (Number) - the page number
pdfjs-thumb-page-canvas =
    .aria-label = { $page } පිටුවේ සිඟිති රුව

## Find panel button title and messages

pdfjs-find-input =
    .placeholder = ලේඛනයේ සොයන්න…
    .title = සොයන්න
pdfjs-find-previous-button =
    .title = මෙම වැකිකඩ කලින් යෙදුණු ස්ථානය සොයන්න
pdfjs-find-previous-button-label = කලින්
pdfjs-find-next-button =
    .title = මෙම වැකිකඩ ඊළඟට යෙදෙන ස්ථානය සොයන්න
pdfjs-find-next-button-label = ඊළඟ
pdfjs-find-highlight-checkbox = සියල්ල උද්දීපනය
pdfjs-find-entire-word-checkbox-label = සමස්ත වචන
pdfjs-find-reached-top = ලේඛනයේ මුදුනට ළඟා විය, පහළ සිට ඉහළට
pdfjs-find-reached-bottom = ලේඛනයේ අවසානයට ළඟා විය, ඉහළ සිට පහළට
pdfjs-find-not-found = වැකිකඩ හමු නොවුණි

## Predefined zoom values

pdfjs-page-scale-width = පිටුවේ පළල
pdfjs-page-scale-auto = ස්වයංක්‍රිය විශාලනය
pdfjs-page-scale-actual = සැබෑ ප්‍රමාණය
# Variables:
#   $scale (Number) - percent value for page scale
pdfjs-page-scale-percent = { $scale }%

## PDF page

# Variables:
#   $page (Number) - the page number
pdfjs-page-landmark =
    .aria-label = පිටුව { $page }

## Loading indicator messages

pdfjs-loading-error = පීඩීඑෆ් පූරණය කිරීමේදී දෝෂයක් සිදු විය.
pdfjs-invalid-file-error = වලංගු නොවන හෝ හානිවූ පීඩීඑෆ් ගොනුවකි.
pdfjs-missing-file-error = මඟහැරුණු පීඩීඑෆ් ගොනුවකි.
pdfjs-unexpected-response-error = අනපේක්‍ෂිත සේවාදායක ප්‍රතිචාරයකි.

## Password

pdfjs-password-label = මෙම පීඩීඑෆ් ගොනුව විවෘත කිරීමට මුරපදය යොදන්න.
pdfjs-password-invalid = වැරදි මුරපදයකි. නැවත උත්සාහ කරන්න.
pdfjs-password-ok-button = හරි
pdfjs-password-cancel-button = අවලංගු
pdfjs-web-fonts-disabled = වියමන අකුරු අබලයි: පීඩීඑෆ් වෙත කාවැද්දූ රුවකුරු භාවිතා කළ නොහැකිය.

## Editing

pdfjs-editor-free-text-button =
    .title = පෙළ
pdfjs-editor-free-text-button-label = පෙළ
pdfjs-editor-ink-button =
    .title = අඳින්න
pdfjs-editor-ink-button-label = අඳින්න
pdfjs-editor-stamp-button =
    .title = රූප සංස්කරණය හෝ එක් කරන්න
pdfjs-editor-stamp-button-label = රූප සංස්කරණය හෝ එක් කරන්න
pdfjs-editor-highlight-button =
    .title = උද්දීපනය
pdfjs-editor-highlight-button-label = උද්දීපනය
pdfjs-highlight-floating-button1 =
    .aria-label = උද්දීපනය
    .title = උද්දීපනය
pdfjs-highlight-floating-button-label = උද්දීපනය
pdfjs-comment-floating-button =
    .aria-label = අදහස
    .title = අදහස
pdfjs-comment-floating-button-label = අදහස
pdfjs-editor-comment-button =
    .aria-label = අදහස
    .title = අදහස
pdfjs-editor-comment-button-label = අදහස
pdfjs-editor-signature-button =
    .title = අත්සන එක් කරන්න
pdfjs-editor-signature-button-label = අත්සන එක් කරන්න

## Default editor aria labels

pdfjs-editor-stamp-editor =
    .aria-label = රූප සංස්කරකය

## Remove button for the various kind of editor.

pdfjs-editor-remove-ink-button =
    .title = ඇඳීම ඉවත් කරන්න
pdfjs-editor-remove-freetext-button =
    .title = පෙළ ඉවත් කරන්න
pdfjs-editor-remove-stamp-button =
    .title = රූපය ඉවත් කරන්න

##

# Editor Parameters
pdfjs-editor-free-text-color-input = වර්ණය
pdfjs-editor-free-text-size-input = තරම
pdfjs-editor-ink-color-input = වර්ණය
pdfjs-editor-ink-thickness-input = ඝණකම
# Used on the button to use an already saved signature.
# Variables:
#   $description (String) - a string describing/labeling the signature.
pdfjs-editor-add-saved-signature-button =
    .title = සුරැකි අත්සන: { $description }
# Used to show how many comments are present in the pdf file.
# Variables:
#   $count (Number) - the number of comments.
pdfjs-editor-comments-sidebar-title =
    { $count ->
        [one] අදහස
       *[other] අදහස්
    }
pdfjs-editor-comments-sidebar-no-comments-link = තව දැනගන්න

## Alt-text dialog

pdfjs-editor-alt-text-dialog-label = විකල්පයක් තෝරන්න
pdfjs-editor-alt-text-mark-decorative-description = මෙය දාර හෝ දිය සලකුණු වැනි අලංකාර රූප සඳහා භාවිතා වේ.
pdfjs-editor-alt-text-cancel-button = අවලංගු
pdfjs-editor-alt-text-save-button = සුරකින්න

## Color picker

pdfjs-editor-colorpicker-yellow =
    .title = කහ
pdfjs-editor-colorpicker-green =
    .title = කොළ
pdfjs-editor-colorpicker-blue =
    .title = නිල්
pdfjs-editor-colorpicker-pink =
    .title = රෝස
pdfjs-editor-colorpicker-red =
    .title = රතු

## Show all highlights
## This is a toggle button to show/hide all the highlights.

pdfjs-editor-highlight-show-all-button-label = සියල්ල පෙන්වන්න
pdfjs-editor-highlight-show-all-button =
    .title = සියල්ල පෙන්වන්න

## New alt-text dialog
## Group note for entire feature: Alternative text (alt text) helps when people can't see the image. This feature includes a tool to create alt text automatically using an AI model that works locally on the user's device to preserve privacy.

pdfjs-editor-new-alt-text-disclaimer-learn-more-url = තව දැනගන්න
pdfjs-editor-new-alt-text-not-now-button = දැන් නොවේ

## Image alt-text settings

pdfjs-editor-alt-text-settings-close-button = වසන්න

## "Annotations removed" bar

pdfjs-editor-undo-bar-undo-button =
    .title = පෙරසේ
pdfjs-editor-undo-bar-undo-button-label = පෙරසේ
pdfjs-editor-undo-bar-close-button =
    .title = වසන්න
pdfjs-editor-undo-bar-close-button-label = වසන්න

## Tab names

# Type is a verb (you can type your name as signature)
pdfjs-editor-add-signature-type-button = ලියන්න
    .title = ලියන්න
# Draw is a verb (you can draw your signature)
pdfjs-editor-add-signature-draw-button = අඳින්න
    .title = අඳින්න
pdfjs-editor-add-signature-image-button = රූපය
    .title = රූපය

## Controls

pdfjs-editor-add-signature-description-default-when-drawing = අත්සන
pdfjs-editor-add-signature-save-checkbox = අත්සන සුරකින්න
pdfjs-editor-add-signature-image-upload-error-description = අන්තර්ජාල සම්බන්‍ධතාව පරීක්‍ෂා කරන්න හෝ වෙනත් රූපයක් උත්සාහ කරන්න.

##  Edit a comment dialog

pdfjs-editor-edit-comment-dialog-cancel-button = අවලංගු

## The view manager is a sidebar displaying different views:
##  - thumbnails;
##  - outline;
##  - attachments;
##  - layers.
## The thumbnails view is used to edit the pdf: remove/insert pages, ...

pdfjs-toggle-views-manager-button1-label = පිටු කළමනාකරණය
pdfjs-views-manager-sidebar =
    .aria-label = පැති තීරුව
pdfjs-views-manager-pages-title = පිටු
pdfjs-views-manager-pages-option-label = පිටු
pdfjs-views-manager-pages-status-none-action-label = පිටු තෝරන්න
pdfjs-views-manager-pages-status-action-button-label = කළමනාකරණය
pdfjs-views-manager-pages-status-copy-button-label = පිටපතක්
pdfjs-views-manager-pages-status-cut-button-label = කපන්න
pdfjs-views-manager-pages-status-delete-button-label = මකන්න
pdfjs-views-manager-status-warning-cut-label = කැපීමට නොහැකි විය. පිටුව නැවුම් කර උත්සාහ කරන්න.
pdfjs-views-manager-status-warning-copy-label = පිටපත් නොවිණි. පිටුව නැවුම් කර උත්සාහ කරන්න.
pdfjs-views-manager-status-warning-delete-label = මැකීමට නොහැකි විය. පිටුව නැවුම් කර උත්සාහ කරන්න.
pdfjs-views-manager-status-warning-save-label = සුරැකීමට නොහැකි විය. පිටුව නැවුම් කර උත්සාහ කරන්න.
pdfjs-views-manager-status-undo-button-label = පෙරසේ
pdfjs-views-manager-status-done-button-label = අහවරයි
pdfjs-views-manager-status-close-button =
    .title = වසන්න
pdfjs-views-manager-status-close-button-label = වසන්න
pdfjs-views-manager-paste-button-label = අලවන්න
# Badge used to promote a new feature in the UI, keep it as short as possible.
# It's spelled uppercase for English, but it can be translated as usual.
pdfjs-new-badge-content = නව
pdfjs-toggle-views-manager-button1 =
    .title = පිටු කළමනාකරණය

## Editor toolbar

pdfjs-editor-add-signature-edit-button-label = සවිස්තරය සංස්කරණය

## Edit signature description dialog

pdfjs-editor-edit-signature-dialog-title = සවිස්තරය සංස්කරණය
