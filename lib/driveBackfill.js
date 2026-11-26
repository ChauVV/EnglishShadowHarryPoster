import { downloadLesson, uploadLesson } from './driveSync';
import { getSession } from './googleAuth';
import { sentencesSeconds } from './sentences';
import { getDriveSeen, getLessonIndex, getLessonSecondsMap, loadLesson, markDriveSeen, setLessonSeconds } from './ytClient';

// Bài có trên máy này nhưng chưa có trên Drive (đẩy lên bị lỗi lúc tạo, bài từ bản cũ, lúc đăng nhập đã bỏ quyền Drive...)
// thì đẩy bù lên, để các thiết bị khác thấy được.
// Chỉ đẩy bài CHƯA TỪNG thấy trên Drive. Bài từng có mà giờ không còn là bài đã bị xóa ở thiết bị khác, đẩy lại sẽ làm nó sống lại.
const RECENT_MS = 2 * 60_000; // bài vừa tạo đang được trang xem bài tự đẩy lên, đừng tranh với nó
const inFlight = new Set(); // nhiều danh sách cùng mở trên một trang thì chỉ đẩy mỗi bài một lần

// driveList: kết quả listLessons(token) vừa lấy
export async function pushMissingLessons(token, driveList) {
  const onDrive = new Set(driveList.map((d) => d.videoId));
  markDriveSeen(onDrive);
  const seen = getDriveSeen();
  const now = Date.now();
  const missing = getLessonIndex().filter((e) => !onDrive.has(e.id) && !seen.has(e.id) && !inFlight.has(e.id) && now - e.savedAt > RECENT_MS);

  for (const { id } of missing) {
    if (getSession()?.token !== token) return; // đổi tài khoản hoặc token đã làm mới: lần liệt kê sau sẽ làm tiếp
    const lesson = loadLesson(id);
    if (!lesson) continue;
    inFlight.add(id);
    try {
      await uploadLesson(token, id, lesson);
      markDriveSeen([id]);
    } catch {
      // Drive lỗi tạm thời: lần mở sau thử lại
    } finally {
      inFlight.delete(id);
    }
  }
}

// Bài chỉ có trong Drive và được lưu từ bản cũ (chưa ghi thời lượng trong thuộc tính file): tải về một lần để biết thời lượng,
// nhớ trên máy này. Bài đã có trên máy thì thời lượng tính từ nội dung nên khỏi tải. Không sửa file trên Drive (sửa sẽ đổi ngày sửa đổi,
// làm đảo thứ tự "mới nhất").
const loadingSeconds = new Set();

export async function fillMissingSeconds(token, driveList) {
  const onThisDevice = new Set(getLessonIndex().map((e) => e.id));
  const known = getLessonSecondsMap();
  const todo = driveList.filter((d) => !d.seconds && !known[d.videoId] && !onThisDevice.has(d.videoId) && !loadingSeconds.has(d.videoId));

  for (const d of todo) {
    if (getSession()?.token !== token) return;
    loadingSeconds.add(d.videoId);
    try {
      const data = await downloadLesson(token, d.fileId);
      setLessonSeconds({ [d.videoId]: sentencesSeconds(data?.sentences) });
    } catch {
      // Drive lỗi tạm thời: lần mở sau thử lại
    } finally {
      loadingSeconds.delete(d.videoId);
    }
  }
}
