const gulp = require('gulp');

const ts = require('gulp-typescript');
const typescript = require('typescript');
const sourcemaps = require('gulp-sourcemaps');
const del = require('del');
const vsce = require('@vscode/vsce');
const nls = require('vscode-nls-dev');

const tsProject = ts.createProject('./tsconfig.json', { typescript });

// If all VS Code langaues are support you can use nls.coreLanguages
const languages = [{ id: 'zh-cn', folderName: 'zh-cn' }];

function clean() {
  return del(['out/**', 'package.nls.*.json']);
}

function compile() {
  return tsProject.src()
    .pipe(sourcemaps.init())
    .pipe(tsProject()).js
    .pipe(nls.rewriteLocalizeCalls())
    .pipe(nls.createAdditionalLanguageFiles(languages, 'i18n', 'out'))
    .pipe(nls.bundleMetaDataFiles('i18n', 'out'))
    .pipe(nls.bundleLanguageFiles())
    .pipe(sourcemaps.write('../out', { includeContent: false, sourceRoot: '../src' }))
    .pipe(gulp.dest('out'));
}

function addI18n() {
  return gulp.src(['package.nls.json'])
    .pipe(nls.createAdditionalLanguageFiles(languages, 'i18n'))
    .pipe(gulp.dest('.'));
}

function publish() {
  return vsce.publish();
}

function package() {
  return vsce.createVSIX();
}

gulp.task('clean', clean);
gulp.task('build', gulp.series(clean, compile, addI18n));
gulp.task('publish', gulp.series(clean, 'build', publish));
gulp.task('package', gulp.series(clean, 'build', package));
