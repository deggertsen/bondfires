package org.bondfires.livepublisher

import android.content.Context
import android.graphics.Bitmap
import android.media.MediaMetadataRetriever
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream

/**
 * Best-effort stored frame for a finished segment capture. Concatenates the
 * durable local init and first fragment into one fragmented MP4 and lifts a
 * frame about a second in. Any failure simply leaves no `thumbnail.jpg`
 * behind: capture, upload and playback are never blocked or delayed.
 */
object SegmentThumbnail {
  /** Width in pixels of the delivered stored frame. */
  const val TARGET_WIDTH = 400

  fun directory(context: Context, localId: String): File? {
    if (!localId.matches(Regex("[a-f0-9-]{36}"))) return null
    return File(context.filesDir, "segments/$localId")
  }

  /** Returns true only when a frame was written to `{directory}/thumbnail.jpg`. */
  suspend fun extract(context: Context, localId: String): Boolean = withContext(Dispatchers.IO) {
    val directory = directory(context, localId) ?: return@withContext false
    val initialization = File(directory, "init.mp4")
    val firstFragment = File(directory, "segment-000000.m4s")
    val output = File(directory, "thumbnail.jpg")
    if (!initialization.exists() || !firstFragment.exists()) return@withContext false
    // One frame per recording: skip when the upload queue already delivered it.
    if (output.exists()) return@withContext true

    val frame = decodeFrame(initialization, firstFragment, directory) ?: return@withContext false
    val encoded = try {
      encodeJpeg(frame, output)
    } catch (error: Throwable) {
      false
    } finally {
      frame.recycle()
    }
    encoded
  }

  private fun decodeFrame(initialization: File, firstFragment: File, directory: File): Bitmap? = try {
    val source = File(directory, "thumbnail-source.tmp")
    try {
      FileOutputStream(source).use { sink ->
        initialization.inputStream().use { it.copyTo(sink) }
        firstFragment.inputStream().use { it.copyTo(sink) }
        sink.fd.sync()
      }
      val retriever = MediaMetadataRetriever()
      try {
        retriever.setDataSource(source.path)
        // About a second in. Captures shorter than the target land mid-clip
        // rather than on the first frame, which can still be settling.
        retriever.getFrameAtTime(1_000_000L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
          ?: retriever.getFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
      } finally {
        retriever.release()
      }
    } finally {
      source.delete()
    }
  } catch (error: Throwable) {
    null
  }

  private fun encodeJpeg(frame: Bitmap, output: File): Boolean {
    // Atomic write: the upload queue and the extractor must never race on a
    // partially written frame.
    val staged = File(output.parentFile, "thumbnail.jpg.tmp")
    val width = frame.width.coerceAtLeast(1)
    val targetWidth = minOf(TARGET_WIDTH, width)
    val bitmap = if (targetWidth < width) {
      val targetHeight = maxOf(1, (frame.height.toLong() * targetWidth / width).toInt())
      Bitmap.createScaledBitmap(frame, targetWidth, targetHeight, true)
    } else {
      frame
    }
    try {
      FileOutputStream(staged).use { stream ->
        if (!bitmap.compress(Bitmap.CompressFormat.JPEG, 70, stream)) return false
        stream.fd.sync()
      }
      return staged.renameTo(output)
    } finally {
      if (bitmap !== frame) bitmap.recycle()
      staged.delete()
    }
  }
}
