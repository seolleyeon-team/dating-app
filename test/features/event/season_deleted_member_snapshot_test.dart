// RETAIN: after account deletion a 3:3 season match keeps the member entry
// with every profile field null and `accountDeleted: true`. The client must
// read that entry without throwing and show the name the server wrote.

import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/data/models/event/event_team_match_model.dart';

void main() {
  test('a deleted member of a season match is read with its null fields', () {
    final team = EventTeamMatchTeamSnapshot.fromMap({
      'groupId': 'g1',
      'memberCount': 3,
      'membersSnapshot': [
        {
          'uid': 'member-kept',
          'displayName': '민지',
          'photoUrl': 'https://example.invalid/p.jpg',
          'universityName': '연세대학교',
          'mannerScore': 4.5,
          'isVerified': true,
          'birthYear': 2003,
          'major': '경영학과',
          'campusLifeZones': ['sinchon'],
        },
        {
          'uid': 'member-deleted',
          'displayName': '탈퇴한 사용자',
          'photoUrl': null,
          'universityId': null,
          'universityName': null,
          'mannerScore': null,
          'isVerified': false,
          'shortIntro': null,
          'birthYear': null,
          'major': null,
          'campusLifeZones': <String>[],
          'accountDeleted': true,
        },
      ],
    });

    expect(team.members, hasLength(2));
    expect(team.memberCount, 3);
    final deleted = team.members[1];
    expect(deleted.uid, 'member-deleted');
    expect(deleted.displayName, '탈퇴한 사용자');
    expect(deleted.photoUrl, isNull);
    expect(deleted.universityId, isNull);
    expect(deleted.universityName, isNull);
    expect(deleted.mannerScore, isNull);
    expect(deleted.isVerified, isFalse);
    expect(deleted.shortIntro, isNull);
    expect(deleted.birthYear, isNull);
    expect(deleted.major, isNull);
    // Written back (local copies) without inventing a value.
    expect(deleted.toMap()['photoUrl'], isNull);
    expect(team.members.first.displayName, '민지');
  });
}
